require("dotenv").config();
const express = require("express");
const path = require("path");
const Handlebars = require("handlebars");
const bodyParser = require("body-parser");
const app = express();
const port = process.env.PORT || 3000;
const azAccountKey = process.env.AZURE_STORAGE_ACCOUNT_KEY;
const azAccountName = process.env.AZURE_STORAGE_ACCOUNT_NAME;
const azContainerName = process.env.AZURE_STORAGE_CONTAINER_NAME;
const DEBUG = process.env.DEBUG === "true";
// Serverless-compatible Puppeteer: @sparticuz/chromium + puppeteer-core
const puppeteer = require("puppeteer-core");
const chromium = require("@sparticuz/chromium");
const fs = require("fs");
const {
  BlobServiceClient,
  StorageSharedKeyCredential,
  generateBlobSASQueryParameters,
  BlobSASPermissions,
} = require("@azure/storage-blob");

app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json({ limit: "10mb" }));
app.use(express.json({ limit: '100mb' }));

function getRandomString(length = 10) {
  const characters =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let result = "";
  for (let i = 0; i < length; i++) {
    result += characters.charAt(Math.floor(Math.random() * characters.length));
  }
  return result;
}

// Resolve the Chromium executable: explicit env override first (container/VM),
// otherwise the @sparticuz/chromium serverless binary.
async function getExecutablePath() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) {
    return process.env.PUPPETEER_EXECUTABLE_PATH;
  }
  return await chromium.executablePath();
}

async function uploadPdfToAzure(pdfBytes) {
  const sharedKeyCredential = new StorageSharedKeyCredential(
    azAccountName,
    azAccountKey
  );
  const blobServiceClient = new BlobServiceClient(
    `https://${azAccountName}.blob.core.windows.net`,
    sharedKeyCredential
  );

  const containerClient = blobServiceClient.getContainerClient(azContainerName);

  const containerExists = await containerClient.exists();
  if (!containerExists) {
    console.error(`Azure container "${azContainerName}" does not exist.`);
    throw new Error("Invalid Container name; does not exist.");
  }

  // Generate random name for pdf file
  const blobName = `${getRandomString()}.pdf`;
  const blockBlobClient = containerClient.getBlockBlobClient(blobName);

  // Upload file bytes to the blob
  const uploadBlobResponse = await blockBlobClient.uploadData(pdfBytes);

  // Generate a SAS token valid for 10 minutes
  const expiryDate = new Date();
  expiryDate.setMinutes(expiryDate.getMinutes() + 10);

  const sasToken = generateBlobSASQueryParameters(
    {
      containerName: azContainerName,
      blobName,
      permissions: BlobSASPermissions.parse("r"), // Read-only permissions
      startsOn: new Date(),
      expiresOn: expiryDate,
    },
    sharedKeyCredential
  ).toString();

  // Construct the full URL
  const blobUrl = `${blockBlobClient.url}?${sasToken}`;
  console.log(`Publicly accessible URL for 10 Minutes: ${blobUrl}`);
  return blobUrl;
}

async function convertArbitraryHTMLToPDF(
  htmlContent,
  headerHTML = undefined,
  footerHTML = undefined
) {
  let browser;

  if (!htmlContent || String(htmlContent).trim() === "") {
    console.error("HTML content for PDF conversion is empty or undefined.");
    throw new Error("HTML content for PDF conversion cannot be empty.");
  }

  try {
    browser = await puppeteer.launch({
      executablePath: await getExecutablePath(),
      defaultViewport: chromium.defaultViewport,
      args: [
        ...chromium.args,
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
      ],
      headless: "new",
    });
    const page = await browser.newPage();

    // Set content and wait for it to load
    await page.setContent(htmlContent, {
      waitUntil: "networkidle0",
      timeout: 30000,
    });

    // Generate the PDF buffer
    const pdfBuffer = await page.pdf({
      format: "A4",
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: headerHTML,
      footerTemplate: footerHTML,
      margin: {
        top: "3cm",
        right: "1cm",
        bottom: "2cm",
        left: "1cm",
      },
    });

    await browser.close();
    return pdfBuffer;
  } catch (error) {
    if (browser) {
      try {
        await browser.close();
      } catch (closeError) {
        console.error(
          "Error closing browser during error handling (PDF):",
          closeError
        );
      }
    }
    console.error(
      "Error in convertArbitraryHTMLToPDF function:",
      error.message,
      error.stack
    );
    throw new Error(`Error converting HTML to PDF: ${error.message}`);
  }
}

async function getImageDataUrl(image_path) {
  // Read the image file as a Buffer
  const imageBuffer = await fs.promises.readFile(image_path);

  // Convert the image Buffer to a Base64 Data URL string
  const imageBase64 = imageBuffer.toString("base64");

  // Add trailing metadata & return
  return `data:image/svg+xml;base64,${imageBase64}`;
}

const getFormattedHtml = async (data, html) => {
  // Read HTML template with 'utf8'
  let formattedHtml = html;

  // Replace placeholders in template
  for (const key in data) {
    const regex = new RegExp(`{{${key}}}`, "g");
    formattedHtml = formattedHtml.replace(regex, data[key]);
  }
  return formattedHtml;
};

async function createPdfFromTemplates(
  data,
  html_path,
  header_html_path = undefined,
  footer_html_path = undefined
) {
  const html = await fs.promises.readFile(html_path, "utf8");
  const headerHtml = await fs.promises.readFile(header_html_path, "utf8");
  const footerHtml = await fs.promises.readFile(footer_html_path, "utf8");
  const formattedHtml = await getFormattedHtml(data, html);
  const formattedHeaderHtml = await getFormattedHtml(data, headerHtml);
  const formattedFooterHtml = await getFormattedHtml(data, footerHtml);
  const pdfBytes = await convertArbitraryHTMLToPDF(
    formattedHtml,
    formattedHeaderHtml,
    formattedFooterHtml
  );
  // Writes the PDF bytes to file
  if (DEBUG) {
    fs.writeFileSync("combined.pdf", pdfBytes);
    return "DEBUG MODE - NO URL - FILE CREATED";
  }
  const finalPdfBlobUrl = await uploadPdfToAzure(pdfBytes);
  return finalPdfBlobUrl;
}

// ---------------------------------------------------------
// 1. CONFIGURATION
// ---------------------------------------------------------
const TEMPLATE_PATH = path.join(__dirname, 'templates/oda-template.html');

// Row Limits per Page
const LIMITS = {
  EVIDENCE: 20,
  ACCOUNTS: 15,
  COORDINATORS: 10,
  HATE_SPEECH: 10
};

// ---------------------------------------------------------
// 2. HELPER FUNCTIONS
// ---------------------------------------------------------
Handlebars.registerHelper('safe', text => new Handlebars.SafeString(text));

function paginateData(items, itemsPerPage, globalPageCounter, sectionTitlePrefix) {
  if (!items || items.length === 0) return [];
  const pages = [];
  for (let i = 0; i < items.length; i += itemsPerPage) {
    const chunk = items.slice(i, i + itemsPerPage);
    pages.push({
      page_index: (i / itemsPerPage) + 1,
      is_first_page: i === 0,
      title: sectionTitlePrefix,
      rows: chunk,
      page_num: globalPageCounter.current++
    });
  }
  return pages;
}

function getFlagHtml(type) {
  if (!type) return "";
  type = type.toLowerCase();
  if (type.includes('hate')) return `<span class="flag flag-hate">HATE</span>`;
  if (type.includes('bot')) return `<span class="flag flag-bot">BOT</span>`;
  if (type.includes('coord')) return `<span class="flag flag-coord">COORD</span>`;
  if (type.includes('burst')) return `<span class="flag flag-burst">BURST</span>`;
  return `<span class="flag flag-medium">${type.toUpperCase()}</span>`;
}

function getSeverityClass(sev) {
  if (!sev) return "flag-medium";
  sev = sev.toLowerCase();
  if (sev === 'critical') return "flag-critical";
  if (sev === 'high') return "flag-high";
  return "flag-medium";
}

async function renderPdf(html) {
  const browser = await puppeteer.launch({
    headless: "new",
    executablePath: await getExecutablePath(),
    defaultViewport: chromium.defaultViewport,
    args: [
      ...chromium.args,
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--font-render-hinting=medium"
    ]
  });

  try {
    const page = await browser.newPage();

    await page.setContent(html, {
      waitUntil: "networkidle0"
    });

    // Optional but recommended for print fidelity
    await page.setViewport({
      width: 2480,
      height: 3508,
      deviceScaleFactor: 2
    });

    // Render PDF into memory
    const pdfBytes = await page.pdf({
      format: "A4",
      printBackground: true,
      preferCSSPageSize: true,
      margin: {
        top: "0mm",
        right: "0mm",
        bottom: "0mm",
        left: "0mm"
      }
    });
    return pdfBytes
  } finally {
    await browser.close();
  }
}



// ------- IN MEMORY DATA STORE -------
// Structure: Map<SessionID, { timestamp: Number, data: Object }>
const sessionStore = new Map();

// AUTOMATIC CLEANUP:
// Since we store data in RAM, we must clear it if a user abandons the process.
// This checks every 5 minutes and deletes sessions older than 30 minutes.
// SERVERLESS GUARD: use unref() so the timer never keeps a serverless
// invocation alive, and skip entirely if timers are unavailable.
const cleanupInterval = setInterval(() => {
  const now = Date.now();
  const TIMEOUT = 30 * 60 * 1000; // 30 minutes

  for (const [id, session] of sessionStore.entries()) {
    if (now - session.timestamp > TIMEOUT) {
      sessionStore.delete(id);
      console.log(`Cleaned up stale session: ${id}`);
    }
  }
}, 5 * 60 * 1000);
if (cleanupInterval && typeof cleanupInterval.unref === "function") {
  cleanupInterval.unref();
}



// Health check
app.get('/', (req, res) => {
  res.json({ service: "oda-report-service", status: "ok" });
});

/**
 * STEP 1: INITIALIZE SESSION
 * Takes a string ID, converts to lowercase, and initializes the session.
 */
app.post('/report/start', (req, res) => {
  let { sessionId } = req.body;

  if (!sessionId || typeof sessionId !== 'string') {
    return res.status(400).json({ error: "sessionId string is required in request body." });
  }

  // Transform to lowercase as requested
  sessionId = sessionId.toLowerCase();

  if (sessionStore.has(sessionId)) {
    return res.status(400).json({ error: "Session ID already exists. Please use a different ID." });
  }

  // Overwrite if exists (or create new)
  sessionStore.set(sessionId, {
    timestamp: Date.now(),
    data: {}
  });

  console.log(`Session started: ${sessionId}`);

  res.json({
    message: "Session started successfully",
    sessionId: sessionId
  });
});

/**
 * STEP 2: APPEND DATA
 */
app.post('/report/update', (req, res) => {
  const body = req.body;

  if (!body.sessionId) return res.status(400).json({ error: "sessionId required" });

  const sessionId = body.sessionId.toLowerCase(); // Normalize to match start

  if (!sessionStore.has(sessionId)) {
    return res.status(404).json({ error: "Session not found. Please start a new session." });
  }

  const session = sessionStore.get(sessionId);
  session.timestamp = Date.now(); // Refresh timestamp


  session.data = { ...session.data, ...body };

  console.log(session.data);
  res.json({ message: "Data saved successfully" });
});

/**
 * STEP 3: GENERATE PDF
 */
app.post('/report/generate', async (req, res) => {
  let { sessionId } = req.body;

  if (!sessionId) return res.status(400).json({ error: "sessionId required" });

  sessionId = sessionId.toLowerCase(); // Normalize

  if (!sessionStore.has(sessionId)) {
    return res.status(404).json({ error: "Session not found." });
  }

  try {
    const session = sessionStore.get(sessionId);
    const input = session.data;

    // -------------------------------------------------------
    // PDF GENERATION LOGIC
    // -------------------------------------------------------
    const compiledTemplate = Handlebars.compile(fs.readFileSync(TEMPLATE_PATH, 'utf8'));

    const pageCounter = { current: 1 };

    const data = {
      REPORT_DATE: input.report_date || new Date().toLocaleDateString(),

      // --- PAGE 1: EXECUTIVE SUMMARY ---
      BLUF_TEXT: input.bluf_text || "",
      KPI_TWEETS_VALUE: input.kpis?.tweets?.value || "0",
      KPI_TWEETS_LABEL: input.kpis?.tweets?.label || "TWEETS",
      KPI_BOT_VALUE: input.kpis?.bot?.value || "0%",
      KPI_BOT_LABEL: input.kpis?.bot?.label || "BOT SCORE",
      KPI_BURST_VALUE: input.kpis?.burst?.value || "N/A",
      KPI_BURST_LABEL: input.kpis?.burst?.label || "BURST",
      KPI_ACCOUNTS_VALUE: input.kpis?.accounts?.value || "0",
      KPI_ACCOUNTS_LABEL: input.kpis?.accounts?.label || "ACCOUNTS",
      KPI_PATTERNS_VALUE: input.kpis?.patterns?.value || "0",
      KPI_PATTERNS_LABEL: input.kpis?.patterns?.label || "PATTERNS",
      KPI_THREAT_VALUE: input.kpis?.threat?.value || "Low",
      KPI_THREAT_LABEL: input.kpis?.threat?.label || "THREAT",
      FINDINGS: input.findings || [],
      THREAT_TEXT_P1: input.threat_text_p1 || "",
      THREAT_TEXT_P2: input.threat_text_p2 || "",
      PAGE_NUM_SUMMARY: pageCounter.current++
    };

    // --- PAGE: VISUAL ANALYTICS ---
    const tInput = input.chart_daily || [];
    const cInput = input.chart_categories || [];
    data.HAS_TEMPORAL = tInput.length > 0;
    data.HAS_CATEGORIES = cInput.length > 0;
    data.SHOW_VISUAL_PAGE = (data.HAS_TEMPORAL || data.HAS_CATEGORIES);

    if (data.SHOW_VISUAL_PAGE) {
      data.PAGE_NUM_VISUALS = pageCounter.current++;
      if (data.HAS_TEMPORAL) {
        const chartBottomY = 400; const chartTopY = 50; const maxBarHeight = chartBottomY - chartTopY;
        const paddingX = 80; const totalWidth = 1096 - (paddingX * 2);
        const tMax = Math.max(...tInput.map(d => d.count), 1);
        const barSlotWidth = totalWidth / tInput.length;
        const barWidth = Math.max(barSlotWidth - 10, 5);

        data.TEMPORAL_BARS = tInput.map((d, i) => {
          const h = Math.floor((d.count / tMax) * maxBarHeight);
          const xPos = paddingX + (i * barSlotWidth);
          return {
            label: d.label, count: d.count, color: d.count > (tMax * 0.8) ? "#c41e3a" : "#3b82f6",
            bar_x: xPos, bar_y: chartBottomY - h, bar_w: barWidth, bar_h: h,
            text_x: xPos + (barWidth / 2), text_y: chartBottomY + 20, val_y: chartBottomY - h - 8
          };
        });
        data.TEMPORAL_TEXT = input.temporal_text || "";
      }
      if (data.HAS_CATEGORIES) {
        const cMax = Math.max(...cInput.map(c => c.value), 1);
        const catColors = ["#c41e3a", "#1a365d", "#f59e0b", "#10b981", "#8b5cf6", "#3b82f6"];
        const rowHeight = 35; const headerHeight = 50; const paddingBottom = 20;
        data.CATEGORY_SVG_HEIGHT = headerHeight + (cInput.length * rowHeight) + paddingBottom;
        data.CATEGORY_BARS = cInput.map((c, i) => {
          const w = Math.floor((c.value / cMax) * 600); const yPos = headerHeight + (i * rowHeight);
          return {
            name: c.name, value: c.value, color: catColors[i % catColors.length],
            bar_x: 180, bar_y: yPos, bar_w: w, bar_h: 20,
            text_x: 170, text_y: yPos + 15, val_x: 180 + w + 10, val_y: yPos + 15
          };
        });
        data.CATEGORY_TEXT = input.category_text || "";
      }
    }

    // --- PAGE: ANALYSIS DETAIL (Updated with Engagement & Hashtags) ---
    data.GEO_TEXT = input.geo_text || "";
    data.BOT_TEXT = input.bot_text || "";
    data.ENGAGEMENT_TEXT = input.engagement_text || "";
    data.HASHTAG_TEXT = input.hashtag_text || "";

    // Show page if ANY of these 4 fields exist
    data.SHOW_ANALYSIS_PAGE = (
      data.GEO_TEXT.length > 0 ||
      data.BOT_TEXT.length > 0 ||
      data.ENGAGEMENT_TEXT.length > 0 ||
      data.HASHTAG_TEXT.length > 0
    );

    if (data.SHOW_ANALYSIS_PAGE) data.PAGE_NUM_ANALYSIS = pageCounter.current++;

    // --- DYNAMIC SECTIONS ---
    const evidenceRaw = (input.evidence_tweets || []).map(t => ({
      text: t.text,
      id: t.id,
      cat: t.category,
      city: t.city,
      dist: t.district,
      coords: t.coords,
      geo: t.geo_label,
      date: t.date,
      dir: t.dir || 'ltr',
      flags: getFlagHtml(t.flag_type),
      url: t?.url || undefined
    }));
    data.EVIDENCE_PAGES = paginateData(evidenceRaw, LIMITS.EVIDENCE, pageCounter, "Twitter Evidence");
    data.EVIDENCE_INTRO = input.evidence_intro || "";

    const accountsRaw = (input.accounts || []).map(a => ({
      handle: a.handle, created: a.created_at, followers: a.followers,
      tweets: a.tweets, bot: a.bot_score, cluster: a.cluster, bio: a.bio
    }));
    data.ACCOUNT_PAGES = paginateData(accountsRaw, LIMITS.ACCOUNTS, pageCounter, "Account Forensics");

    const coordRaw = (input.coordinators || []).map((c, i) => ({
      rank: i + 1, handle: c.handle, score: c.score, role: c.role,
      cluster: c.cluster, phrases: c.phrases, rationale: c.rationale
    }));
    data.COORD_PAGES = paginateData(coordRaw, LIMITS.COORDINATORS, pageCounter, "Top Coordinators");
    data.COORD_TEXT = input.coord_text || "";
    data.GRAPH_TITLE = input.network_graph_title || "Network Topology";

    const hateRaw = (input.hate_speech || []).map(h => ({
      phrase: h.phrase, dir: h.dir || 'ltr', cat: h.category, freq: h.frequency,
      accts: h.accounts_count, sev: h.severity, date: h.date,
      sev_class: getSeverityClass(h.severity)
    }));
    data.HATE_PAGES = paginateData(hateRaw, LIMITS.HATE_SPEECH, pageCounter, "Hate Speech Analysis");
    data.HATE_TEXT = input.hate_text || "";
    data.PATTERNS = input.coordination_patterns || [];

    // --- PAGE: QA ---
    data.PAGE_NUM_LAST = pageCounter.current;
    data.QA_SCORE = input.qa_score || "100";
    data.FINAL_ASSESSMENT = input.final_assessment || "Verified.";
    data.QA_CHECKS = input.qa_checks || [];

    const html = compiledTemplate(data);

    // convert HTML to PDF
    const pdfBytes = await renderPdf(html);

    // Upload PDF to Azure (fallback: serve locally when Azure creds are missing)
    let finalBlobUrl;
    if (azAccountKey && azAccountName && azContainerName) {
      finalBlobUrl = await uploadPdfToAzure(pdfBytes);
    } else {
      fs.writeFileSync("/tmp/last-report.pdf", pdfBytes);
      const base = process.env.PUBLIC_BASE_URL || (req.protocol + "://" + req.get("host"));
      finalBlobUrl = base + "/report/last";
      console.log("Azure creds missing - PDF saved locally, serving at /report/last");
    }


    // -------------------------------------------------------
    // CLEAR DATA AFTER GENERATION
    // -------------------------------------------------------
    sessionStore.delete(sessionId);
    console.log(`Generated and cleared session: ${sessionId}`);

    res.json({
      message: "Link created successfully",
      url: finalBlobUrl
    });

  } catch (e) {
    console.error(e);
    res.status(500).send("Error: " + e.message);
  }
});

// SERVERLESS EXPORT: Vercel's api/index.js imports the app; only bind a
// port when running as a standalone server (local / container / sandbox).
if (require.main === module) {
  
app.get('/report/last', (req, res) => {
  if (fs.existsSync('/tmp/last-report.pdf')) {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="oda-report.pdf"');
    res.send(fs.readFileSync('/tmp/last-report.pdf'));
  } else {
    res.status(404).json({ error: 'No report generated yet' });
  }
});

app.listen(port, "0.0.0.0", () => {
    console.log(`oda-report-service listening on 0.0.0.0:${port}`);
  });
}

module.exports = app;
