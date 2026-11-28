import cors from "cors";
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" }));

const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;
const APP_BASE_URL = process.env.APP_BASE_URL;
const ONLYOFFICE_URL = process.env.ONLYOFFICE_URL;

const MAX_FILE_SIZE =
  Number(process.env.MAX_FILE_SIZE_MB || 50) * 1024 * 1024;

if (!JWT_SECRET || !APP_BASE_URL || !ONLYOFFICE_URL) {
  throw new Error("Missing required .env configuration");
}

const FILES_DIR = process.env.UPLOAD_DIR ||
  path.join(__dirname, "files");

fs.mkdirSync(FILES_DIR, { recursive: true });
const allowedExtensions = new Set([
  ".xlsx",
  ".xls",
  ".xlsm"
]);

//function getFilePath(id) {
 // if (!/^[a-f0-9-]{36}$/i.test(id)) {
  //  throw new Error("Invalid file ID");
 // }

 // const filename = fs.readdirSync(FILES_DIR).find(
 //   name => name.startsWith(id + ".")
//  );

//  if (!filename) return null;

//  return path.join(FILES_DIR, filename);
//}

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

app.get("/health", (req, res) => {
  res.json({
    success: true,
    server: "Excel Flutter Viewer",
    onlyoffice: ONLYOFFICE_URL
  });
});

// =====================================================
// UPLOAD EXCEL
// =====================================================

app.post("/api/upload", upload.single("file"), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        error: "No Excel file uploaded"
      });
    }

    const id = req.file.filename.split("_")[0];

    res.json({
      success: true,
      id,
      filename: req.file.originalname,
      size: req.file.size,
      editorUrl: `${APP_BASE_URL}/editor/${id}`
    });

  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

// =====================================================
// DOWNLOAD ORIGINAL WORKBOOK
// ONLYOFFICE USES THIS URL TO READ THE FILE
// =====================================================

app.get("/api/files/:id/download", (req, res) => {
  try {
    const filePath = getFilePath(req.params.id);

    if (!filePath) {
      return res.status(404).send("File not found");
    }

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );

    res.sendFile(filePath);

  } catch (error) {
    res.status(400).send(error.message);
  }
});

// =====================================================
// EDITOR PAGE
// =====================================================

app.get("/editor/:id", (req, res) => {
  try {
    const id = req.params.id;

    const filePath = getFilePath(id);

    if (!filePath) {
      return res.status(404).send("Excel file not found");
    }

    const filename = getOriginalName(filePath);

    const ext = path.extname(filename).toLowerCase().slice(1);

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

        url: `${APP_BASE_URL}/api/files/${id}/download`,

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
// =====================================================

app.get("/api/files", (req, res) => {
  try {
    const files = fs.readdirSync(FILES_DIR)
      .filter(name => !name.endsWith(".tmp"))
      .map(name => {
        const fullPath = path.join(FILES_DIR, name);
        const stat = fs.statSync(fullPath);

        return {
          id: name.split("_")[0],
          filename: name,
          size: stat.size,
          modified: stat.mtime
        };
      });

    res.json(files);

  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

// =====================================================
// DELETE FILE
// =====================================================

app.delete("/api/files/:id", (req, res) => {
  try {
    const filePath = getFilePath(req.params.id);

    if (!filePath) {
      return res.status(404).json({
        error: "File not found"
      });
    }

    fs.unlinkSync(filePath);

    res.json({
      success: true
    });

  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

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
