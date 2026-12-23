import {afterEach, describe, expect, it, vi} from "vitest";
import {
  base64UrlToUint8Array,
  bufferToBase64Url,
  classifyWebAuthnError,
  createPasskeyCredential,
  getPasskeyCredential,
  isWebAuthnSupported,
} from "../shared/lib/webauthn";

const encodeText = (text: string) => new TextEncoder().encode(text);

describe("native WebAuthn helpers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("round-trips standard unpadded base64url including URL-safe characters", () => {
    const samples = [
      new Uint8Array([]),
      new Uint8Array([0]),
      new Uint8Array([251, 255, 254, 63, 62]),
      encodeText("webauthn-rs-challenge-payload"),
    ];
    for (const sample of samples) {
      const encoded = bufferToBase64Url(sample);
      expect(encoded).not.toMatch(/[+/=]/);
      expect(Array.from(base64UrlToUint8Array(encoded))).toEqual(Array.from(sample));
    }
  });

  it("creates registration credentials without parseCreationOptionsFromJSON or toJSON (iOS Safari safe)", async () => {
    const challengeBytes = new Uint8Array([1, 2, 3, 251, 255]);
    const userIdBytes = new Uint8Array([10, 20, 30]);
    const excludeIdBytes = new Uint8Array([42, 43]);
    const rawIdBytes = new Uint8Array([99, 100, 101]);
    const clientDataBytes = encodeText('{"type":"webauthn.create"}');
    const attestationBytes = new Uint8Array([7, 8, 9, 10]);

    const create = vi.fn().mockResolvedValueOnce({
      id: bufferToBase64Url(rawIdBytes),
      rawId: rawIdBytes.buffer,
      type: "public-key",
      authenticatorAttachment: "platform",
      response: {
        clientDataJSON: clientDataBytes.buffer,
        attestationObject: attestationBytes.buffer,
        // Intentionally omit getTransports and toJSON to mirror older iOS WebKit.
      },
      getClientExtensionResults: () => ({credProps: {rk: true}}),
    });
    vi.stubGlobal("navigator", {credentials: {create, get: vi.fn()}});

    const result = await createPasskeyCredential({
      rp: {name: "Cents", id: "cents.example"},
      user: {id: bufferToBase64Url(userIdBytes), name: "operator", displayName: "Operator"},
      challenge: bufferToBase64Url(challengeBytes),
      pubKeyCredParams: [{type: "public-key", alg: -7}],
      excludeCredentials: [{id: bufferToBase64Url(excludeIdBytes), type: "public-key", transports: ["internal"]}],
      timeout: 60000,
    });

    const passed = create.mock.calls[0][0].publicKey as PublicKeyCredentialCreationOptions;
    expect(Array.from(new Uint8Array(passed.challenge as ArrayBufferView as Uint8Array))).toEqual(Array.from(challengeBytes));
    expect(Array.from(new Uint8Array(passed.user.id as Uint8Array))).toEqual(Array.from(userIdBytes));
    expect(Array.from(new Uint8Array(passed.excludeCredentials![0].id as Uint8Array))).toEqual(Array.from(excludeIdBytes));
    expect(result).toEqual({
      id: bufferToBase64Url(rawIdBytes),
      rawId: bufferToBase64Url(rawIdBytes),
      type: "public-key",
      authenticatorAttachment: "platform",
      response: {
        clientDataJSON: bufferToBase64Url(clientDataBytes),
        attestationObject: bufferToBase64Url(attestationBytes),
      },
      clientExtensionResults: {credProps: {rk: true}},
    });
  });

  it("gets assertion credentials without parseRequestOptionsFromJSON or toJSON and omits empty userHandle", async () => {
    const challengeBytes = new Uint8Array([5, 6, 7]);
    const allowIdBytes = new Uint8Array([11, 12]);
    const rawIdBytes = new Uint8Array([11, 12]);
    const authData = new Uint8Array([21, 22, 23]);
    const signature = new Uint8Array([31, 32, 33]);
    const clientData = encodeText('{"type":"webauthn.get"}');

    const get = vi.fn().mockResolvedValueOnce({
      id: bufferToBase64Url(rawIdBytes),
      rawId: rawIdBytes.buffer,
      type: "public-key",
      response: {
        clientDataJSON: clientData.buffer,
        authenticatorData: authData.buffer,
        signature: signature.buffer,
        userHandle: new ArrayBuffer(0),
      },
    });
    vi.stubGlobal("navigator", {credentials: {create: vi.fn(), get}});

    const result = await getPasskeyCredential({
      challenge: bufferToBase64Url(challengeBytes),
      rpId: "cents.example",
      allowCredentials: [{id: bufferToBase64Url(allowIdBytes), type: "public-key"}],
      userVerification: "preferred",
    });

    expect(result.response).not.toHaveProperty("userHandle");
    expect(result).toEqual({
      id: bufferToBase64Url(rawIdBytes),
      rawId: bufferToBase64Url(rawIdBytes),
      type: "public-key",
      response: {
        clientDataJSON: bufferToBase64Url(clientData),
        authenticatorData: bufferToBase64Url(authData),
        signature: bufferToBase64Url(signature),
      },
      clientExtensionResults: {},
    });
  });

  it("classifies WebAuthn errors and checks browser/secure context support", () => {
    expect(classifyWebAuthnError(new DOMException("cancelled", "NotAllowedError"))).toBe("cancelled");
    expect(classifyWebAuthnError(new DOMException("aborted", "AbortError"))).toBe("cancelled");
    expect(classifyWebAuthnError(new DOMException("exists", "InvalidStateError"))).toBe("already_registered");
    expect(classifyWebAuthnError(new DOMException("insecure", "SecurityError"))).toBe("unsupported");
    expect(classifyWebAuthnError(new Error("boom"))).toBe("failed");

    vi.stubGlobal("window", {isSecureContext: true});
    expect(isWebAuthnSupported()).toBe(false);

    class FakePublicKeyCredential {}
    vi.stubGlobal("navigator", {credentials: {create: vi.fn(), get: vi.fn()}});
    vi.stubGlobal("window", {isSecureContext: false, PublicKeyCredential: FakePublicKeyCredential});
    expect(isWebAuthnSupported()).toBe(false);
    vi.stubGlobal("window", {isSecureContext: true, PublicKeyCredential: FakePublicKeyCredential});
    expect(isWebAuthnSupported()).toBe(true);
  });
});
