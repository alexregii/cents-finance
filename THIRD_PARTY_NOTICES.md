# Third-party notices

Cents uses open-source Rust and JavaScript packages. The exact versions and
checksums are in [Cargo.lock](backend-rust/Cargo.lock) and
[package-lock.json](frontend-react/package-lock.json). Each dependency retains
its license. The server uses SQLite, rusqlite, tiny_http, chrono and reqwest.
The browser app uses React, AG Charts Community, Motion and Number Flow.

Onest is bundled under the [SIL Open Font License](frontend-react/public/fonts/OFL.txt).
The compatibility schema and admin translations include material from Django
under its [BSD license](docs/DJANGO-LICENSE.txt). The application runs without a Python interpreter.
The container uses Alpine Linux, including its OpenSSL packages for local
bank certificate generation. List installed packages with `apk info -v`.
[Alpine packages and sources](https://pkgs.alpinelinux.org/packages?branch=v3.24)
include the upstream licenses and build recipes.

[Dependency licenses](docs/DEPENDENCY-LICENSES.txt) groups the license files
from the Linux Rust dependency graph and browser runtime by package. Published
MPL-2.0 crate sources are available at the versioned links in that file.
The optional [MCP connector](integrations/mcp/README.md) runs separately
with its own [pinned packages](integrations/mcp/requirements.txt).

## Lucide

```text
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part
of Feather (MIT). All other copyright (c) for Lucide are held by Lucide
Contributors 2022.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

## SQLCipher, WebAuthn and encrypted file storage

WebAuthn uses [webauthn-rs](https://crates.io/crates/webauthn-rs/0.6.3) under MPL-2.0. File encryption uses [ring](https://crates.io/crates/ring/0.17.14). SQLCipher Community Edition is bundled via rusqlite.

```text
Copyright (c) 2025, ZETETIC LLC
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:
    * Redistributions of source code must retain the above copyright
      notice, this list of conditions and the following disclaimer.
    * Redistributions in binary form must reproduce the above copyright
      notice, this list of conditions and the following disclaimer in the
      documentation and/or other materials provided with the distribution.
    * Neither the name of the ZETETIC LLC nor the
      names of its contributors may be used to endorse or promote products
      derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY ZETETIC LLC ''AS IS'' AND ANY
EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL ZETETIC LLC BE LIABLE FOR ANY
DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND
ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

```
