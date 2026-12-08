// enclave — wraps secrets with a key that lives in this Mac's Secure Enclave
// and can only be used with a fingerprint enrolled when the key was made.
//
//   enclave available          → {"ok":true,"available":true|false}
//   enclave create             → {"ok":true,"key":"<base64 handle>","public":"<base64 x963>"}
//   enclave seal   (stdin JSON {public, secret})        → {"ok":true,"sealed":"<base64>"}
//   enclave open   (stdin JSON {key, items:{name:sealed}, reason}) → {"ok":true,"secrets":{name:value}}   ONE Touch ID prompt
//
// The "key" handle is not the key: it is a reference only this Mac's Secure
// Enclave can use. Sealing needs no fingerprint (it uses the public half).
// Opening does. Secrets travel on stdin and stdout, never in arguments.
//
// Sealed form: 65 bytes ephemeral public key (x963) + AES-GCM combined box.
// Key: ECDH(ephemeral, enclave key) → HKDF-SHA256, salt = both public keys.

import Foundation
import CryptoKit
import LocalAuthentication

let INFO = Data("agentsignal-trader enclave v1".utf8)

func out(_ obj: [String: Any]) -> Never {
    let data = try! JSONSerialization.data(withJSONObject: obj)
    FileHandle.standardOutput.write(data)
    exit((obj["ok"] as? Bool) == true ? 0 : 1)
}
func fail(_ code: String, _ message: String) -> Never { out(["ok": false, "code": code, "error": message]) }

func input() -> [String: Any] {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { fail("input", "Expected JSON on stdin") }
    return obj
}
func b64(_ obj: [String: Any], _ name: String) -> Data {
    guard let s = obj[name] as? String, let d = Data(base64Encoded: s) else { fail("input", "Missing or invalid \(name)") }
    return d
}

func symmetricKey(_ shared: SharedSecret, _ ephemeralPublic: Data, _ enclavePublic: Data) -> SymmetricKey {
    shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: ephemeralPublic + enclavePublic, sharedInfo: INFO, outputByteCount: 32)
}

let args = CommandLine.arguments
guard args.count == 2 else { fail("usage", "enclave available|create|seal|open") }

switch args[1] {
case "available":
    var err: NSError?
    let bio = LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &err)
    out(["ok": true, "available": SecureEnclave.isAvailable && bio, "enclave": SecureEnclave.isAvailable, "biometrics": bio])

case "create":
    guard SecureEnclave.isAvailable else { fail("no_enclave", "This Mac has no Secure Enclave") }
    var cfErr: Unmanaged<CFError>?
    // biometryCurrentSet: fingerprint only, no password fallback; adding or removing a finger ends the key.
    guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                                                       [.privateKeyUsage, .biometryCurrentSet], &cfErr) else {
        fail("access", "Could not build the access rule")
    }
    do {
        let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: access)
        out(["ok": true, "key": key.dataRepresentation.base64EncodedString(),
             "public": key.publicKey.x963Representation.base64EncodedString()])
    } catch { fail("create", "\(error)") }

case "seal":
    let obj = input()
    let pubData = b64(obj, "public")
    guard let secret = obj["secret"] as? String, !secret.isEmpty else { fail("input", "Missing secret") }
    do {
        let enclavePublic = try P256.KeyAgreement.PublicKey(x963Representation: pubData)
        let ephemeral = P256.KeyAgreement.PrivateKey()
        let ephemeralPublic = ephemeral.publicKey.x963Representation
        let shared = try ephemeral.sharedSecretFromKeyAgreement(with: enclavePublic)
        let box = try AES.GCM.seal(Data(secret.utf8), using: symmetricKey(shared, ephemeralPublic, pubData))
        out(["ok": true, "sealed": (ephemeralPublic + box.combined!).base64EncodedString()])
    } catch { fail("seal", "\(error)") }

case "open":
    // One prompt for every item: the same authenticated context is used for each.
    let obj = input()
    let handle = b64(obj, "key")
    guard let items = obj["items"] as? [String: String], !items.isEmpty else { fail("input", "Missing items") }
    let context = LAContext()
    context.localizedReason = (obj["reason"] as? String) ?? "unlock a wallet key"
    // ENCLAVE_NO_UI=1: never show the prompt. Opening must then fail, which is how a test proves the fingerprint is really required.
    if ProcessInfo.processInfo.environment["ENCLAVE_NO_UI"] == "1" { context.interactionNotAllowed = true }
    do {
        let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: handle, authenticationContext: context)
        let enclavePublic = key.publicKey.x963Representation
        var secrets: [String: String] = [:]
        for (name, encoded) in items {
            guard let sealed = Data(base64Encoded: encoded), sealed.count > 65 + 28 else { fail("input", "Sealed value for \(name) is not valid") }
            let ephemeralPublic = Data(sealed.prefix(65))
            let shared = try key.sharedSecretFromKeyAgreement(with: P256.KeyAgreement.PublicKey(x963Representation: ephemeralPublic))
            let box = try AES.GCM.SealedBox(combined: sealed.dropFirst(65))
            let plain = try AES.GCM.open(box, using: symmetricKey(shared, ephemeralPublic, enclavePublic))
            guard let text = String(data: plain, encoding: .utf8) else { fail("open", "Not text") }
            secrets[name] = text
        }
        out(["ok": true, "secrets": secrets])
    } catch let e as LAError where e.code == .userCancel || e.code == .appCancel || e.code == .systemCancel {
        fail("cancelled", "Touch ID was cancelled")
    } catch let e as LAError where e.code == .notInteractive {
        fail("no_ui", "A fingerprint is required")
    } catch { fail("open", "\(error)") }

default:
    fail("usage", "enclave available|create|seal|open")
}
