import { initializeApp, cert } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getDatabase } from "firebase-admin/database";
import express from "express";
import multer from "multer";
import dotenv from "dotenv";
import jwt from "jsonwebtoken";
import axios from "axios";

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { pipeline } from "stream/promises";
import { fileURLToPath } from "url";
dotenv.config();

// =====================================================
// FIREBASE ADMIN INITIALIZATION
// =====================================================

dotenv.config();

const firebaseServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;

if (!firebaseServiceAccount) {
  throw new Error(
    "FIREBASE_SERVICE_ACCOUNT environment variable is missing"
  );
}

let serviceAccount;

try {
  serviceAccount = JSON.parse(firebaseServiceAccount);
} catch (error) {
  throw new Error(
    "Invalid Firebase service account JSON: " + error.message
  );
}

const firebaseApp = initializeApp({
  credential: cert(serviceAccount),
  databaseURL:
    "https://power-estate-dfe0a-default-rtdb.firebaseio.com"
});

const db = getDatabase(firebaseApp);
const auth = getAuth(firebaseApp);

console.log("Firebase Admin initialized successfully!");
// =====================================================
// SERVER CONFIGURATION
// =====================================================

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

app.use(express.json({ limit: "10mb" }));

const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;
const APP_BASE_URL = process.env.APP_BASE_URL;
const ONLYOFFICE_URL = process.env.ONLYOFFICE_URL;

const MAX_FILE_SIZE =
  Number(process.env.MAX_FILE_SIZE_MB || 50) * 1024 * 1024;

const DOWNLOAD_TOKEN_SECRET =
  process.env.DOWNLOAD_TOKEN_SECRET;

if (
  !JWT_SECRET ||
  !DOWNLOAD_TOKEN_SECRET ||
  !APP_BASE_URL ||
  !ONLYOFFICE_URL
) {
  throw new Error("Missing required .env configuration");
}
const FILES_DIR = path.join(__dirname, "files");

fs.mkdirSync(FILES_DIR, { recursive: true });

const allowedExtensions = new Set([
  ".xlsx",
  ".xls",
  ".xlsm"
]);


 // =====================================================
 // AUTHENTICATION
 // =====================================================

async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization;

    if (!header || !header.startsWith("Bearer ")) {
      return res.status(401).json({
        error: "Missing authentication token"
      });
    }

    const token = header.substring(7);

    const decoded = await auth.verifyIdToken(token);

    req.user = decoded;

    console.log("-----------------------------------");
    console.log("AUTHENTICATED USER");
    console.log("UID:", decoded.uid);
    console.log("Email:", decoded.email);
    console.log("Admin:", decoded.admin);
    console.log("Super Admin:", decoded.superAdmin);
    console.log("-----------------------------------");

    next();

  } catch (error) {
    console.error("Authentication error:", error.message);

    return res.status(401).json({
      error: "Invalid authentication token"
    });
  }
}

// =====================================================
// ADMIN PERMISSION
// =====================================================

function requireAdmin(req, res, next) {
  console.log("ADMIN CHECK:", {
    uid: req.user?.uid,
    admin: req.user?.admin,
    superAdmin: req.user?.superAdmin,
    path: req.originalUrl
  });

  if (
    req.user.admin !== true &&
    req.user.superAdmin !== true
  ) {
    console.log("ADMIN ACCESS DENIED");

    return res.status(403).json({
      error: "Admin permission required"
    });
  }

  console.log("ADMIN ACCESS GRANTED");

  next();
}


// =====================================================
// FILE HELPERS
// =====================================================

function getFilePath(id) {
  if (!/^[a-f0-9-]{36}$/i.test(id)) {
    throw new Error("Invalid file ID");
  }

  const filename = fs.readdirSync(FILES_DIR).find(
    name => name.startsWith(id + "_")
  );

  if (!filename) return null;

  return path.join(FILES_DIR, filename);
}

function getOriginalName(filePath) {
  return path.basename(filePath).replace(
    /^[a-f0-9-]{36}_/i,
    ""
  );
}

// =====================================================
// MULTER UPLOAD
// =====================================================

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, FILES_DIR);
  },

  filename: (req, file, cb) => {
    const id = crypto.randomUUID();

    const ext = path.extname(file.originalname).toLowerCase();

    const safeName = path.basename(
      file.originalname,
      path.extname(file.originalname)
    ).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);

    cb(null, `${id}_${safeName}${ext}`);
  }
});

const upload = multer({
  storage,

  limits: {
    fileSize: MAX_FILE_SIZE,
    files: 1
  },

  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();

    if (!allowedExtensions.has(ext)) {
      return cb(new Error("Only XLSX, XLS and XLSM are allowed"));
    }

    cb(null, true);
  }
});

// =====================================================
// HEALTH CHECK
// =====================================================

app.get(
  "/api/users/:userId/files",
  authenticate,
  requireAdmin,
  async (req, res) => {
    try {
      const targetUserId = req.params.userId;

      // Confirm that the target Firebase user exists.
      await auth.getUser(targetUserId);

      // Get file records belonging to this user.
      const snapshot = await db
        .ref("files")
        .orderByChild("userId")
        .equalTo(targetUserId)
        .once("value");

      const files = [];
      const staleRecords = [];

      for (const child of Object.values(snapshot.val() || {})) {
        // Find the actual physical Excel file.
        const filePath = getFilePath(child.id);

        if (!filePath) {
          console.log(
            "Physical file missing. Removing stale record:",
            child.id
          );

          staleRecords.push(child.id);
          continue;
        }

        // Confirm it is an actual file.
        const stats = await fs.promises.stat(filePath);

        if (!stats.isFile()) {
          staleRecords.push(child.id);
          continue;
        }

        // Return only files that physically exist.
        files.push({
          ...child,
          size: stats.size,
          filename: child.filename || getOriginalName(filePath)
        });
      }

      // Remove Firebase records for missing physical files.
      for (const id of staleRecords) {
        await db.ref("files/" + id).remove();
      }

      console.log(
        `Files found for user ${targetUserId}: ${files.length}`
      );

      console.log(
        `Stale records cleaned: ${staleRecords.length}`
      );

      return res.json({
        success: true,
        files: files
      });

    } catch (error) {
      console.error("Load user files error:", error);

      return res.status(500).json({
        success: false,
        error: "Unable to load this user's files"
      });
    }
  }
);

app.get("/health", (req, res) => {
  res.json({
    success: true,
    server: "Excel Flutter Viewer",
    onlyoffice: ONLYOFFICE_URL
  });
});

// =====================================================
// UPLOAD EXCEL
// ADMIN UPLOADS FILE FOR A SPECIFIC USER
// =====================================================

app.post(
  "/api/upload",
  authenticate,
  requireAdmin,
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          error: "No Excel file uploaded"
        });
      }

      const userId = req.body.userId;

      if (!userId || typeof userId !== "string") {
        await fs.promises.unlink(req.file.path);

        return res.status(400).json({
          error: "Target user ID is required"
        });
      }

      // Verify that the target user exists.
      await auth.getUser(userId);

      const id = req.file.filename.split("_")[0];

      const metadata = {
        id: id,
        filename: req.file.originalname,
        userId: userId,
        uploadedBy: req.user.uid,
        size: req.file.size,
        storagePath: req.file.filename,
        uploadedAt: Date.now()
      };

      // Save file ownership in Firebase.
      await db.ref("files/" + id).set(metadata);

      return res.json({
        success: true,
        id: id,
        filename: req.file.originalname,
        userId: userId,
        size: req.file.size,
        editorUrl: `${APP_BASE_URL}/editor/${id}`
      });

    } catch (error) {
      if (req.file) {
        await fs.promises.unlink(req.file.path).catch(() => {});
      }

      console.error("Upload error:", error);

      return res.status(500).json({
        error: "Failed to upload Excel file"
      });
    }
  }
);

// =====================================================
// CREATE TEMPORARY EDITOR ACCESS TOKEN
// ONLY FILE OWNER OR ADMIN CAN OPEN THE FILE
// =====================================================

app.post(
  "/api/files/:id/editor-token",
  authenticate,
  async (req, res) => {
    try {
      const id = req.params.id;

      if (!/^[a-f0-9-]{36}$/i.test(id)) {
        return res.status(400).json({
          error: "Invalid file ID"
        });
      }

      const snapshot = await db.ref("files/" + id).once("value");

      if (!snapshot.exists()) {
        return res.status(404).json({
          error: "File not found"
        });
      }

      const file = snapshot.val();

      const isAdmin =
        req.user.admin === true ||
        req.user.superAdmin === true;

      if (!isAdmin && file.userId !== req.user.uid) {
        return res.status(403).json({
          error: "You do not own this file"
        });
      }

      const filePath = getFilePath(id);

      if (!filePath) {
        return res.status(404).json({
          error: "Excel file not found"
        });
      }

      const accessToken = jwt.sign(
        {
          fileId: id,
          userId: req.user.uid,
          purpose: "editor-access"
        },
        JWT_SECRET,
        {
          expiresIn: "5m"
        }
      );

      return res.json({
        success: true,
        editorUrl:
          `${APP_BASE_URL}/editor/${id}?access=${encodeURIComponent(accessToken)}`
      });

    } catch (error) {
      console.error("Editor authorization error:", error);

      res.status(500).json({
        error: "Unable to authorize editor access"
      });
    }
  }
);

// =====================================================
// SECURE DOWNLOAD
// ONLYOFFICE MUST PRESENT A VALID TOKEN
// =====================================================

app.get("/api/files/:id/download", (req, res) => {
  try {
    const id = req.params.id;
    const token = req.query.token;

    if (!token) {
      return res.status(401).send("Access denied");
    }

    // Verify the download token.
    const decoded = jwt.verify(
      token,
      DOWNLOAD_TOKEN_SECRET,
      {
        issuer: "excel-viewer",
        audience: "onlyoffice-download"
      }
    );

    // Ensure the token belongs to this exact file.
    if (
      decoded.fileId !== id ||
      decoded.purpose !== "onlyoffice-download"
    ) {
      return res.status(403).send("Invalid download permission");
    }

    const filePath = getFilePath(id);

    if (!filePath) {
      return res.status(404).send("File not found");
    }

    res.setHeader(
      "Content-Type",
      "application/octet-stream"
    );

    res.setHeader(
      "Cache-Control",
      "private, no-store"
    );

    res.sendFile(filePath);

  } catch (error) {
    console.error("Download denied:", error.message);

    return res.status(401).send("Invalid or expired download token");
  }
});

// =====================================================
// EDITOR PAGE
// =====================================================

app.get("/editor/:id", (req, res) => {
  try {
    const id = req.params.id;

    // Verify temporary editor access token.
    const accessToken = req.query.access;

    if (!accessToken) {
      return res.status(401).send("Access denied");
    }

    const access = jwt.verify(
      accessToken,
      JWT_SECRET
    );

    if (
      access.fileId !== id ||
      access.purpose !== "editor-access" ||
      !access.userId
    ) {
      return res.status(403).send("Invalid editor permission");
    }

    const filePath = getFilePath(id);

    if (!filePath) {
      return res.status(404).send("Excel file not found");
    }

    const filename = getOriginalName(filePath);

    const ext = path.extname(filename).toLowerCase().slice(1);

    const downloadToken = jwt.sign(
      {
        fileId: id,
        purpose: "onlyoffice-download"
      },
      DOWNLOAD_TOKEN_SECRET,
      {
        expiresIn: "10m",
        issuer: "excel-viewer",
        audience: "onlyoffice-download"
      }
    );

    const config = {
      documentType: "cell",

      type: "desktop",

      width: "100%",
      height: "100%",

      document: {
        title: filename,
        fileType: ext,

        // New key for each editor session.
        key: `${id}-${Date.now()}`,

        url: `${APP_BASE_URL}/api/files/${id}/download?token=${encodeURIComponent(downloadToken)}`,

        permissions: {
          chat: false,
          comment: false,
          copy: false,
          download: false,
          edit: false,
          fillForms: false,
          print: false,
          review: false
        }
      },

      editorConfig: {
        mode: "view",

        lang: "en",

        callbackUrl:
          `${APP_BASE_URL}/api/onlyoffice/callback/${id}`,

        user: {
          id: "local-user",
          name: "Local User"
        },

        customization: {
          compactToolbar: true,
          hideRightMenu: true,

          hideFormulaBar: true,

          features: {
            tabStyle: {
              mode: "line"
            },
            tabBackground: {
              mode: "toolbar"
            }
          }
        }
      }
    };

    // Sign the entire editor configuration.
    config.token = jwt.sign(config, JWT_SECRET);

    // Safely serialize the configuration for HTML.
    const configJson = JSON.stringify(config)
      .replace(/</g, "\\u003c");

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">

  <meta name="viewport"
        content="width=device-width, initial-scale=1.0">

  <title>${filename.replace(/[&<>"']/g, "")}</title>

  <style>
    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
    }

    html, body {
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: #f5f5f5;
    }

    #placeholder {
      width: 100%;
      height: 100%;
    }

    #loading {
      position: fixed;
      inset: 0;
      display: flex;
      justify-content: center;
      align-items: center;
      background: white;
      font-family: Arial;
      z-index: 10;
    }
  </style>

  <script src="${ONLYOFFICE_URL}/web-apps/apps/api/documents/api.js"></script>
</head>

<body>

  <div id="loading">Loading Excel workbook...</div>

  <div id="placeholder"></div>

  <script>
    const config = ${configJson};

    try {
      const editor = new DocsAPI.DocEditor(
        "placeholder",
        config
      );

      window.addEventListener("load", () => {
        document.getElementById("loading").style.display = "none";
      });

    } catch (error) {
      document.getElementById("loading").innerText =
        "Editor initialization failed: " + error.message;
    }
  </script>

</body>
</html>
`;

    res.type("html").send(html);

  } catch (error) {
    console.error("Editor error:", error);

    if (error.name === "JsonWebTokenError" ||
        error.name === "TokenExpiredError") {
      return res.status(401).send("Invalid or expired editor access");
    }

    res.status(500).send(error.message);
  }
});

// =====================================================
// ONLYOFFICE SAVE CALLBACK
// =====================================================

app.post("/api/onlyoffice/callback/:id", async (req, res) => {
  const id = req.params.id;

  try {
    const filePath = getFilePath(id);

    if (!filePath) {
      return res.status(404).json({
        error: 1,
        message: "File not found"
      });
    }

    const body = req.body;

    console.log("ONLYOFFICE callback:", {
      id,
      status: body.status
    });

    // Status 2 = document ready for saving.
    // Status 6 = force-save completed.
    if (
      (body.status === 2 || body.status === 6) &&
      body.url
    ) {
      const tempPath = filePath + ".tmp";

      try {
        const response = await axios.get(body.url, {
          responseType: "stream",
          timeout: 120000,
          maxRedirects: 5
        });

        await pipeline(
          response.data,
          fs.createWriteStream(tempPath)
        );

        // Replace the original only after download succeeds.
        await fs.promises.rename(tempPath, filePath);

        console.log("Workbook saved successfully:", filePath);

      } catch (error) {
        await fs.promises.rm(tempPath, {
          force: true
        });

        throw error;
      }
    }

    return res.json({
      error: 0
    });

  } catch (error) {
    console.error("Save callback failed:", error);

    return res.status(500).json({
      error: 1
    });
  }
});

// =====================================================
// LIST FILES
// ADMIN SEES ALL FILES
// USER SEES ONLY OWN FILES
// =====================================================

app.get("/api/files", authenticate, async (req, res) => {
  try {
    const isAdmin =
      req.user.admin === true ||
      req.user.superAdmin === true;

    let snapshot;

    if (isAdmin) {
      snapshot = await db.ref("files").once("value");
    } else {
      snapshot = await db.ref("files")
        .orderByChild("userId")
        .equalTo(req.user.uid)
        .once("value");
    }

    const files = [];

    snapshot.forEach(child => {
      files.push(child.val());
    });

    res.json(files);

  } catch (error) {
    console.error("List files error:", error);

    res.status(500).json({
      error: "Unable to load files"
    });
  }
});

// =====================================================
// DELETE FILE
// ADMIN ONLY
// =====================================================


app.delete(
  "/api/files/:id",
  authenticate,
  requireAdmin,
  async (req, res) => {
    try {
      const id = req.params.id;

      if (!/^[a-f0-9-]{36}$/i.test(id)) {
        return res.status(400).json({
          success: false,
          error: "Invalid file ID"
        });
      }

      // Check Firebase metadata.
      const snapshot = await db.ref("files/" + id).once("value");

      if (!snapshot.exists()) {
        return res.status(404).json({
          success: false,
          error: "File record not found"
        });
      }

      // Locate physical file.
      const filePath = getFilePath(id);

      // Delete physical file if it exists.
      if (filePath) {
        await fs.promises.unlink(filePath);

        console.log("Physical file deleted:", filePath);
      } else {
        console.log("Physical file already missing:", id);
      }

      // Always remove Firebase metadata.
      await db.ref("files/" + id).remove();

      console.log("Firebase metadata deleted:", id);

      return res.json({
        success: true,
        message: "File and metadata deleted successfully"
      });

    } catch (error) {
      console.error("Delete file error:", error);

      return res.status(500).json({
        success: false,
        error: error.message
      });
    }
  }
);


// =====================================================
// ERROR HANDLER
// =====================================================

app.use((error, req, res, next) => {
  console.error(error);

  res.status(400).json({
    error: error.message || "Request failed"
  });
});

// =====================================================
// START
// =====================================================

app.listen(PORT, "0.0.0.0", () => {
  console.log("-----------------------------------");
  console.log("Excel Viewer Node.js Server");
  console.log("-----------------------------------");

  console.log(`API: http://0.0.0.0:${PORT}`);

  console.log(`ONLYOFFICE: ${ONLYOFFICE_URL}`);

  console.log("Ready.");
});
