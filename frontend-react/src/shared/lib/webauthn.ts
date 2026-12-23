export type PublicKeyCredentialDescriptorJSON = {
  id: string;
  type: PublicKeyCredentialType;
  transports?: AuthenticatorTransport[];
};

export type PublicKeyCredentialCreationOptionsJSON = {
  rp: PublicKeyCredentialRpEntity;
  user: {
    id: string;
    name: string;
    displayName: string;
  };
  challenge: string;
  pubKeyCredParams: PublicKeyCredentialParameters[];
  timeout?: number;
  excludeCredentials?: PublicKeyCredentialDescriptorJSON[];
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  attestation?: AttestationConveyancePreference;
  extensions?: AuthenticationExtensionsClientInputs;
};

export type PublicKeyCredentialRequestOptionsJSON = {
  challenge: string;
  timeout?: number;
  rpId?: string;
  allowCredentials?: PublicKeyCredentialDescriptorJSON[];
  userVerification?: UserVerificationRequirement;
  extensions?: AuthenticationExtensionsClientInputs;
};

export type RegistrationResponseJSON = {
  id: string;
  rawId: string;
  type: string;
  authenticatorAttachment?: string;
  response: {
    clientDataJSON: string;
    attestationObject: string;
    transports?: string[];
  };
  clientExtensionResults: AuthenticationExtensionsClientOutputs;
};

export type AuthenticationResponseJSON = {
  id: string;
  rawId: string;
  type: string;
  authenticatorAttachment?: string;
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string;
  };
  clientExtensionResults: AuthenticationExtensionsClientOutputs;
};

export type WebAuthnErrorKind = "cancelled" | "already_registered" | "unsupported" | "failed";

export function base64UrlToUint8Array(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function bufferToBase64Url(buffer: ArrayBuffer | ArrayBufferView): string {
  const bytes = buffer instanceof Uint8Array
    ? buffer
    : ArrayBuffer.isView(buffer)
      ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
      : new Uint8Array(buffer);
  let binary = "";
  for (let index = 0; index < bytes.length; index++) binary += String.fromCharCode(bytes[index]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function isWebAuthnSupported(): boolean {
  return typeof window !== "undefined"
    && window.isSecureContext !== false
    && typeof window.PublicKeyCredential !== "undefined"
    && typeof navigator !== "undefined"
    && Boolean(navigator.credentials)
    && typeof navigator.credentials.create === "function"
    && typeof navigator.credentials.get === "function";
}

function decodeDescriptor(descriptor: PublicKeyCredentialDescriptorJSON): PublicKeyCredentialDescriptor {
  return {
    type: descriptor.type,
    id: base64UrlToUint8Array(descriptor.id),
    ...(descriptor.transports ? {transports: descriptor.transports} : {}),
  };
}

function extensionResults(credential: PublicKeyCredential): AuthenticationExtensionsClientOutputs {
  try {
    return typeof credential.getClientExtensionResults === "function" ? credential.getClientExtensionResults() : {};
  } catch {
    return {};
  }
}

export async function createPasskeyCredential(options: PublicKeyCredentialCreationOptionsJSON, signal?: AbortSignal): Promise<RegistrationResponseJSON> {
  const publicKey: PublicKeyCredentialCreationOptions = {
    rp: options.rp,
    user: {
      ...options.user,
      id: base64UrlToUint8Array(options.user.id),
    },
    challenge: base64UrlToUint8Array(options.challenge),
    pubKeyCredParams: options.pubKeyCredParams,
    ...(options.timeout !== undefined ? {timeout: options.timeout} : {}),
    ...(options.excludeCredentials ? {excludeCredentials: options.excludeCredentials.map(decodeDescriptor)} : {}),
    ...(options.authenticatorSelection ? {authenticatorSelection: options.authenticatorSelection} : {}),
    ...(options.attestation ? {attestation: options.attestation} : {}),
    ...(options.extensions ? {extensions: options.extensions} : {}),
  };

  const credential = await navigator.credentials.create({publicKey, signal}) as PublicKeyCredential | null;
  if (!credential) throw new DOMException("No credential returned", "NotAllowedError");
  const response = credential.response as AuthenticatorAttestationResponse;
  let transports: string[] | undefined;
  try {
    if (typeof response.getTransports === "function") {
      const list = response.getTransports();
      if (Array.isArray(list) && list.length) transports = list;
    }
  } catch { /* Some iOS WebKit builds omit getTransports(). */ }

  const rawId = bufferToBase64Url(credential.rawId);
  const attachment = "authenticatorAttachment" in credential && typeof credential.authenticatorAttachment === "string"
    ? credential.authenticatorAttachment
    : undefined;
  return {
    id: credential.id || rawId,
    rawId,
    type: credential.type || "public-key",
    ...(attachment ? {authenticatorAttachment: attachment} : {}),
    response: {
      clientDataJSON: bufferToBase64Url(response.clientDataJSON),
      attestationObject: bufferToBase64Url(response.attestationObject),
      ...(transports ? {transports} : {}),
    },
    clientExtensionResults: extensionResults(credential),
  };
}

export async function getPasskeyCredential(options: PublicKeyCredentialRequestOptionsJSON, signal?: AbortSignal): Promise<AuthenticationResponseJSON> {
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: base64UrlToUint8Array(options.challenge),
    ...(options.timeout !== undefined ? {timeout: options.timeout} : {}),
    ...(options.rpId ? {rpId: options.rpId} : {}),
    ...(options.allowCredentials ? {allowCredentials: options.allowCredentials.map(decodeDescriptor)} : {}),
    ...(options.userVerification ? {userVerification: options.userVerification} : {}),
    ...(options.extensions ? {extensions: options.extensions} : {}),
  };

  const credential = await navigator.credentials.get({publicKey, signal}) as PublicKeyCredential | null;
  if (!credential) throw new DOMException("No credential returned", "NotAllowedError");
  const response = credential.response as AuthenticatorAssertionResponse;
  const rawId = bufferToBase64Url(credential.rawId);
  const attachment = "authenticatorAttachment" in credential && typeof credential.authenticatorAttachment === "string"
    ? credential.authenticatorAttachment
    : undefined;
  const userHandle = response.userHandle && response.userHandle.byteLength > 0
    ? bufferToBase64Url(response.userHandle)
    : undefined;
  return {
    id: credential.id || rawId,
    rawId,
    type: credential.type || "public-key",
    ...(attachment ? {authenticatorAttachment: attachment} : {}),
    response: {
      clientDataJSON: bufferToBase64Url(response.clientDataJSON),
      authenticatorData: bufferToBase64Url(response.authenticatorData),
      signature: bufferToBase64Url(response.signature),
      ...(userHandle ? {userHandle} : {}),
    },
    clientExtensionResults: extensionResults(credential),
  };
}

export function classifyWebAuthnError(error: unknown): WebAuthnErrorKind {
  const name = typeof error === "object" && error !== null && "name" in error ? String(error.name) : "";
  if (name === "NotAllowedError" || name === "AbortError") return "cancelled";
  if (name === "InvalidStateError") return "already_registered";
  if (name === "NotSupportedError" || name === "SecurityError") return "unsupported";
  return "failed";
}
