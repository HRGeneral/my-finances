import Capacitor
import LocalAuthentication
import Security

@objc(BiometricPlugin)
public class BiometricPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "BiometricPlugin"
    public let jsName = "Biometric"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "unlock", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "passkeyStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "savePasskey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "loadPasskey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearPasskey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "refreshPasskey", returnType: CAPPluginReturnPromise)
    ]

    private let passkeyService = "com.hayden.myfinances.passkey"
    private let passkeyAccount = "vault"

    @objc func unlock(_ call: CAPPluginCall) {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) else {
            let notEnrolled = (error as? LAError)?.code == .biometryNotEnrolled
            call.resolve([
                "ok": false,
                "unavailable": true,
                "error": notEnrolled
                    ? "Set up Face ID in Settings, then try again."
                    : "Face ID is not available on this iPhone."
            ])
            return
        }
        context.evaluatePolicy(
            .deviceOwnerAuthenticationWithBiometrics,
            localizedReason: "Unlock My Finances"
        ) { success, evalError in
            DispatchQueue.main.async {
                if success {
                    call.resolve(["ok": true])
                    return
                }
                let cancelled = (evalError as? LAError)?.code == .userCancel
                call.resolve([
                    "ok": false,
                    "error": cancelled ? "cancelled" : "Face ID did not match. Try again."
                ])
            }
        }
    }

    @objc func passkeyStatus(_ call: CAPPluginCall) {
        let passkeys = readPasskeys()
        call.resolve([
            "hasPasskey": !passkeys.isEmpty,
            "email": passkeys.last?["email"] as? String ?? ""
        ])
    }

    @objc func savePasskey(_ call: CAPPluginCall) {
        guard let uid = call.getString("uid"),
              let email = call.getString("email"),
              let refreshToken = call.getString("refreshToken") else {
            call.reject("Passkey details are missing.")
            return
        }
        confirmBiometric(reason: "Add a passkey for My Finances") { ok, error in
            if !ok {
                call.resolve(["ok": false, "error": error ?? "cancelled"])
                return
            }
            var passkeys = self.readPasskeys().filter { ($0["uid"] as? String) != uid }
            passkeys.append([
                "uid": uid,
                "email": email,
                "refreshToken": refreshToken,
                "idToken": call.getString("idToken") ?? "",
                "expiresAt": call.getDouble("expiresAt") ?? 0
            ])
            self.writePasskeys(passkeys)
            call.resolve(["ok": true, "hasPasskey": true, "email": email])
        }
    }

    @objc func loadPasskey(_ call: CAPPluginCall) {
        let wanted = (call.getString("email") ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let passkeys = readPasskeys()
        let match = wanted.isEmpty
            ? passkeys.last
            : passkeys.first { (($0["email"] as? String) ?? "").lowercased() == wanted }
        guard let match else {
            call.resolve(["ok": false, "error": "Add a passkey in Settings after you sign in with email."])
            return
        }
        confirmBiometric(reason: "Sign in to My Finances") { ok, error in
            if !ok {
                call.resolve(["ok": false, "error": error ?? "cancelled"])
                return
            }
            call.resolve([
                "ok": true,
                "uid": match["uid"] as? String ?? "",
                "email": match["email"] as? String ?? "",
                "refreshToken": match["refreshToken"] as? String ?? "",
                "idToken": match["idToken"] as? String ?? "",
                "expiresAt": match["expiresAt"] as? Double ?? 0
            ])
        }
    }

    @objc func refreshPasskey(_ call: CAPPluginCall) {
        guard let uid = call.getString("uid"),
              let email = call.getString("email"),
              let refreshToken = call.getString("refreshToken") else {
            call.reject("Passkey details are missing.")
            return
        }
        var passkeys = readPasskeys()
        guard let index = passkeys.firstIndex(where: { ($0["uid"] as? String) == uid }) else {
            call.resolve(["ok": true, "updated": false])
            return
        }
        passkeys[index] = [
            "uid": uid,
            "email": email,
            "refreshToken": refreshToken,
            "idToken": call.getString("idToken") ?? "",
            "expiresAt": call.getDouble("expiresAt") ?? 0
        ]
        writePasskeys(passkeys)
        call.resolve(["ok": true, "updated": true])
    }

    @objc func clearPasskey(_ call: CAPPluginCall) {
        guard let uid = call.getString("uid") else {
            call.reject("Passkey details are missing.")
            return
        }
        confirmBiometric(reason: "Remove the passkey for My Finances") { ok, error in
            if !ok {
                call.resolve(["ok": false, "error": error ?? "cancelled"])
                return
            }
            self.writePasskeys(self.readPasskeys().filter { ($0["uid"] as? String) != uid })
            call.resolve(["ok": true, "hasPasskey": false])
        }
    }

    private func confirmBiometric(reason: String, done: @escaping (Bool, String?) -> Void) {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) else {
            done(true, nil)
            return
        }
        context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason) { success, evalError in
            DispatchQueue.main.async {
                if success {
                    done(true, nil)
                    return
                }
                let cancelled = (evalError as? LAError)?.code == .userCancel
                done(false, cancelled ? "cancelled" : "Face ID did not match. Try again.")
            }
        }
    }

    private func readPasskeys() -> [[String: Any]] {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: passkeyService,
            kSecAttrAccount as String: passkeyAccount,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data,
              let parsed = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
            return []
        }
        return parsed
    }

    private func writePasskeys(_ passkeys: [[String: Any]]) {
        let data = (try? JSONSerialization.data(withJSONObject: passkeys)) ?? Data()
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: passkeyService,
            kSecAttrAccount as String: passkeyAccount
        ]
        SecItemDelete(query as CFDictionary)
        var add = query
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        SecItemAdd(add as CFDictionary, nil)
    }
}
