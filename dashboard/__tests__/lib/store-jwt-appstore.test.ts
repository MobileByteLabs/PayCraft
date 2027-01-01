/** @jest-environment node */
import { generateKeyPairSync } from "node:crypto"
import { importSPKI, jwtVerify } from "jose"
import { appStoreConnectToken } from "@/lib/store-jwt"

// The token is signed with Web Crypto (the Cloudflare runtime rejects jose's Node signing path), so prove an
// independent verifier accepts it with exactly the claims App Store Connect requires.
test("the App Store Connect token verifies as ES256 with Apple's claims", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const token = await appStoreConnectToken({
    keyId: "KEY123",
    issuerId: "issuer-1",
    privateKeyP8: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  })
  const pub = await importSPKI(publicKey.export({ type: "spki", format: "pem" }) as string, "ES256")
  const { payload, protectedHeader } = await jwtVerify(token, pub, { audience: "appstoreconnect-v1", issuer: "issuer-1" })
  expect(protectedHeader).toEqual({ alg: "ES256", kid: "KEY123", typ: "JWT" })
  expect(payload.exp! - payload.iat!).toBe(900)
})
