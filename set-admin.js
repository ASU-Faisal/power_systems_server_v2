
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

import { initializeApp, cert } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

dotenv.config();

// Your Firebase Admin service account path
const serviceAccountPath = path.resolve(
  process.env.FIREBASE_SERVICE_ACCOUNT_PATH ||
  "./firebase-service-account.json"
);

// Read Firebase service account
if (!fs.existsSync(serviceAccountPath)) {
  throw new Error(
    `Firebase service account file not found: ${serviceAccountPath}`
  );
}

const serviceAccount = JSON.parse(
  fs.readFileSync(serviceAccountPath, "utf8")
);

// Initialize Firebase Admin
const app = initializeApp({
  credential: cert(serviceAccount),
});

const auth = getAuth(app);

// Your existing Super Admin UID
const SUPER_ADMIN_UID = "iwVkjImsrjbrFSSRhyq5iA7E3yU2";

async function setAdmin() {
  try {
    console.log("Checking Firebase user...");

    // Get Firebase Authentication user
    const user = await auth.getUser(SUPER_ADMIN_UID);

    // Preserve existing custom claims
    const existingClaims = user.customClaims || {};

    // Assign administrator permissions
    await auth.setCustomUserClaims(SUPER_ADMIN_UID, {
      ...existingClaims,
      admin: true,
      superAdmin: true,
    });

    console.log("\n================================");
    console.log("SUPER ADMIN ASSIGNED SUCCESSFULLY");
    console.log("================================");
    console.log("UID:", user.uid);
    console.log("Email:", user.email);
    console.log("Admin:", true);
    console.log("Super Admin:", true);
    console.log("================================\n");

  } catch (error) {
    console.error("\nFAILED TO ASSIGN ADMIN:");
    console.error(error.message);
    process.exitCode = 1;

  } finally {
    await app.delete();
  }
}

setAdmin();
