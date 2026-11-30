import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { createServer as createViteServer, ViteDevServer } from "vite";
import dotenv from "dotenv";
import { STRUCTURED_PROGRAMS, getProgramBySlug } from "./src/data/bivouacNomadesPrograms";
import { mockCamps } from "./src/lib/mockData";
import { tours } from "./src/lib/toursData";
import { getCanonicalPath, getCanonicalUrl, normalizePathname, SITE_ORIGIN } from "./src/lib/canonical";

dotenv.config();

const app = express();
const PORT = 3000;

// Baseline security headers (preserving iframe preview compatibility)
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(self)");
  next();
});

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ limit: "1mb", extended: true }));

// Simple in-memory rate limiter for sensitive API endpoints
const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();
function rateLimit(maxRequests: number, windowMs: number) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const entry = rateLimitBuckets.get(ip);
    if (!entry || now > entry.resetAt) {
      rateLimitBuckets.set(ip, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (entry.count >= maxRequests) {
      return res.status(429).json({ error: "Too many requests. Please try again later." });
    }
    entry.count += 1;
    return next();
  };
}

function isWithinDirectory(baseDir: string, targetPath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget.startsWith(resolvedBase + path.sep);
}

function verifyBearerSecret(authHeader: string | undefined, expectedSecret: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ") || !expectedSecret) {
    return false;
  }
  const provided = authHeader.slice("Bearer ".length).trim();
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expectedSecret, "utf8");
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function detectImageType(buffer: Buffer): "webp" | "jpg" | "png" | null {
  if (buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "jpg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "png";
  }
  // WEBP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "webp";
  }
  return null;
}

const IMAGES_BASE_DIR = path.resolve(process.cwd(), "public", "images");

// Serve static images with strict path confinement and resilient extension resolution
app.use("/images", (req, res, next) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");

  let requestedRelPath: string;
  try {
    requestedRelPath = decodeURIComponent(req.path);
  } catch {
    return res.status(400).json({ error: "Invalid image path" });
  }

  if (requestedRelPath.includes("\0")) {
    return res.status(400).json({ error: "Invalid image path" });
  }

  const sanitizedRelPath = requestedRelPath.replace(/^\/+/, "");
  const fullPath = path.resolve(IMAGES_BASE_DIR, sanitizedRelPath);

  if (!isWithinDirectory(IMAGES_BASE_DIR, fullPath)) {
    return res.status(403).json({ error: "Access denied" });
  }

  if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
    return res.sendFile(fullPath);
  }

  // Resilient fallback: search for alternative extensions within IMAGES_BASE_DIR
  const ext = path.extname(sanitizedRelPath);
  const withoutExt = ext ? sanitizedRelPath.slice(0, -ext.length) : sanitizedRelPath;
  const candidates = [
    withoutExt + ".webp",
    withoutExt + ".jpg",
    withoutExt + ".jpeg",
    withoutExt + ".png",
    withoutExt + ".jpg.jpg",
    withoutExt + ".jpg.webp",
    withoutExt + ".jpg.jpeg",
    sanitizedRelPath + ".webp",
    sanitizedRelPath + ".jpg",
    sanitizedRelPath + ".jpg.jpg"
  ];

  for (const candidate of candidates) {
    const candidatePath = path.resolve(IMAGES_BASE_DIR, candidate);
    if (
      isWithinDirectory(IMAGES_BASE_DIR, candidatePath) &&
      fs.existsSync(candidatePath) &&
      fs.statSync(candidatePath).isFile()
    ) {
      return res.sendFile(candidatePath);
    }
  }

  next();
}, express.static(IMAGES_BASE_DIR));

app.use(express.static(path.join(process.cwd(), "public")));

// API Routes
app.get("/api/health", (req, res) => {
  res.json({ status: "ok", time: new Date().toISOString() });
});

// Protected Image Upload Endpoint (Admin Bearer Token + Magic-Byte & Size Validation)
const ALLOWED_UPLOAD_EXTS = new Set([".webp", ".jpg", ".jpeg", ".png"]);
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024; // 4 MB decoded binary max

app.post(
  "/api/upload-lodge-image",
  rateLimit(20, 15 * 60 * 1000),
  express.json({ limit: "6mb" }),
  (req, res) => {
    try {
      const adminSecret = process.env.ADMIN_API_TOKEN || "";
      if (!adminSecret) {
        return res.status(503).json({ error: "Upload endpoint is disabled until ADMIN_API_TOKEN is configured" });
      }
      if (!verifyBearerSecret(req.headers.authorization, adminSecret)) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const { destination, lodge, filename, base64Data } = req.body || {};
      if (
        typeof destination !== "string" ||
        typeof lodge !== "string" ||
        typeof filename !== "string" ||
        typeof base64Data !== "string"
      ) {
        return res.status(400).json({ error: "Invalid request payload" });
      }

      const safeDest = destination.trim().toLowerCase();
      const safeLodge = lodge.trim().toLowerCase();
      const safeFilename = path.basename(filename.trim());

      if (!/^[a-z0-9-]+$/.test(safeDest) || !/^[a-z0-9-]+$/.test(safeLodge)) {
        return res.status(400).json({ error: "Invalid destination or lodge identifier" });
      }
      if (!/^[a-zA-Z0-9._-]+$/.test(safeFilename)) {
        return res.status(400).json({ error: "Invalid filename" });
      }

      const ext = path.extname(safeFilename).toLowerCase();
      if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
        return res.status(400).json({ error: "Only .webp, .jpg, .jpeg, and .png images are allowed" });
      }

      const cleanBase64 = base64Data.replace(/^data:image\/(webp|jpeg|jpg|png);base64,/i, "");
      const buffer = Buffer.from(cleanBase64, "base64");
      if (buffer.length === 0 || buffer.length > MAX_UPLOAD_BYTES) {
        return res.status(400).json({ error: "Image exceeds maximum allowed size (4 MB)" });
      }

      const detectedType = detectImageType(buffer);
      if (!detectedType) {
        return res.status(400).json({ error: "Uploaded file content is not a valid JPG, PNG, or WebP image" });
      }

      // Write strictly inside public/images/destinations/<safeDest>/<safeLodge>/
      const publicTargetDir = path.resolve(IMAGES_BASE_DIR, "destinations", safeDest, safeLodge);
      if (!isWithinDirectory(IMAGES_BASE_DIR, publicTargetDir)) {
        return res.status(403).json({ error: "Access denied" });
      }
      if (!fs.existsSync(publicTargetDir)) {
        fs.mkdirSync(publicTargetDir, { recursive: true });
      }
      const publicFilePath = path.resolve(publicTargetDir, safeFilename);
      if (!isWithinDirectory(publicTargetDir, publicFilePath)) {
        return res.status(403).json({ error: "Access denied" });
      }
      fs.writeFileSync(publicFilePath, buffer);

      const publicUrl = `/images/destinations/${safeDest}/${safeLodge}/${safeFilename}`;
      console.log(`[Upload] Stored verified ${detectedType} image (${buffer.length} bytes)`);

      return res.json({ success: true, url: publicUrl, size: buffer.length, version: Date.now() });
    } catch (err: any) {
      console.error("[Upload] Error:", err);
      return res.status(500).json({ error: "Upload failed" });
    }
  }
);

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function applySeoHead(
  html: string,
  options: {
    title?: string;
    description?: string;
    canonicalUrl: string;
    robots?: string;
  }
): string {
  let out = html
    .replace(/<link\s+rel="canonical"[^>]*>\s*/gi, "")
    .replace(/<meta\s+property="og:url"[^>]*>\s*/gi, "")
    .replace(/<meta\s+name="robots"[^>]*>\s*/gi, "");

  if (options.title) {
    out = out.replace(/<title[^>]*>.*?<\/title>/i, `<title data-rh="true">${escapeHtmlAttr(options.title)}</title>`);
    out = out.replace(
      /<meta\s+property="og:title"\s+content=".*?"[^>]*\/?>/i,
      `<meta property="og:title" content="${escapeHtmlAttr(options.title)}" data-rh="true" />`
    );
  }
  if (options.description) {
    out = out.replace(
      /<meta\s+name="description"\s+content=".*?"[^>]*\/?>/i,
      `<meta name="description" content="${escapeHtmlAttr(options.description)}" data-rh="true" />`
    );
    out = out.replace(
      /<meta\s+property="og:description"\s+content=".*?"[^>]*\/?>/i,
      `<meta property="og:description" content="${escapeHtmlAttr(options.description)}" data-rh="true" />`
    );
  }

  const headInjections = [
    `<link rel="canonical" href="${escapeHtmlAttr(options.canonicalUrl)}" data-rh="true" />`,
    `<meta property="og:url" content="${escapeHtmlAttr(options.canonicalUrl)}" data-rh="true" />`,
    ...(options.robots ? [`<meta name="robots" content="${escapeHtmlAttr(options.robots)}" data-rh="true" />`] : []),
  ].join("\n    ");

  return out.replace(/<\/head>/i, `    ${headInjections}\n  </head>`);
}

// Pre-render & SEO Injector for Crawlers and Search Engines
function renderPreRenderedHtml(urlPath: string, rawHtml: string): string {
  const cleanPath = getCanonicalPath(urlPath);
  const pageUrl = getCanonicalUrl(cleanPath);
  let modifiedHtml = rawHtml;

  // 1. Program Pages: /foum-zguid/:slug
  const isProgramRoute = cleanPath.startsWith("/foum-zguid/") && cleanPath.length > "/foum-zguid/".length;
  const programSlug = isProgramRoute ? cleanPath.replace(/^\/foum-zguid\//, "") : "";
  const program = programSlug ? getProgramBySlug(programSlug) : undefined;

  if (program) {
    const seoTitle = `${program.seoTitle} | Dunecamps`;
    const metaDesc = program.metaDescription;

    modifiedHtml = applySeoHead(modifiedHtml, {
      title: seoTitle,
      description: metaDesc,
      canonicalUrl: getCanonicalUrl(program.path),
    });

    // Inject Pre-rendered Semantic HTML inside #root so crawlers receive complete content
    const semanticBody = `
      <div id="root">
        <article class="ssr-pre-rendered" style="max-width: 1100px; margin: 0 auto; padding: 2rem 1.5rem; font-family: system-ui, -apple-system, sans-serif; color: #0B132B;">
          <header style="margin-bottom: 2rem; border-bottom: 1px solid #BA7517/20; padding-bottom: 1.5rem;">
            <p style="color: #BA7517; font-weight: bold; text-transform: uppercase; font-size: 0.85rem; letter-spacing: 0.05em; margin: 0 0 0.5rem 0;">
              ${program.campName} · ${program.destination}
            </p>
            <h1 style="font-size: 2.25rem; line-height: 1.2; margin: 0 0 1rem 0; font-family: Georgia, serif;">
              ${program.title}
            </h1>
            <p style="font-size: 1.1rem; color: #4b5563; margin: 0 0 1rem 0;">
              <strong>Duration:</strong> ${program.durationLabel} | 
              <strong>Official Direct Price:</strong> ${program.pricePerPerson} € / person | 
              <strong>Rating:</strong> ${program.rating} / 5.0 (${program.reviewCount} verified reviews)
            </p>
            <p style="font-size: 1rem; line-height: 1.6; color: #374151;">
              ${program.editorialSummary}
            </p>
          </header>

          <section style="margin-bottom: 2rem;">
            <h2 style="font-size: 1.5rem; font-family: Georgia, serif; color: #0B132B; margin-bottom: 1rem;">
              Key Experience Highlights
            </h2>
            <ul style="line-height: 1.8; color: #374151;">
              ${program.highlights.map(h => `<li>${h}</li>`).join("")}
            </ul>
          </section>

          <section style="margin-bottom: 2rem;">
            <h2 style="font-size: 1.5rem; font-family: Georgia, serif; color: #0B132B; margin-bottom: 1rem;">
              Day-by-Day Expedition Itinerary
            </h2>
            ${program.itinerary.map(day => `
              <div style="background: #faf7f2; border: 1px solid #e5e7eb; border-radius: 12px; padding: 1.25rem; margin-bottom: 1rem;">
                <h3 style="margin: 0 0 0.5rem 0; font-size: 1.15rem; color: #0B132B;">
                  Day ${day.day}: ${day.title}
                </h3>
                <p style="color: #6b7280; font-size: 0.85rem; margin: 0 0 0.75rem 0;">
                  <strong>Sector:</strong> ${day.location} | <strong>Meals:</strong> ${day.mealsIncluded.join(", ")}
                </p>
                <p style="margin: 0 0 0.75rem 0; line-height: 1.6; color: #374151;">
                  ${day.description}
                </p>
                ${day.activities && day.activities.length ? `
                  <p style="font-size: 0.85rem; color: #4b5563; margin: 0;">
                    <strong>Activities:</strong> ${day.activities.join(" • ")}
                  </p>
                ` : ""}
              </div>
            `).join("")}
          </section>

          <section style="margin-bottom: 2rem; display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 1.5rem;">
            <div style="background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 12px; padding: 1.25rem;">
              <h3 style="color: #166534; margin: 0 0 0.75rem 0; font-size: 1rem; text-transform: uppercase;">
                Included in the ${program.pricePerPerson} € Price
              </h3>
              <ul style="line-height: 1.6; font-size: 0.9rem; color: #1f2937; padding-left: 1.25rem;">
                ${program.inclusions.map(inc => `<li>${inc}</li>`).join("")}
              </ul>
            </div>
            <div style="background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 12px; padding: 1.25rem;">
              <h3 style="color: #4b5563; margin: 0 0 0.75rem 0; font-size: 1rem; text-transform: uppercase;">
                Excluded / Not Included
              </h3>
              <ul style="line-height: 1.6; font-size: 0.9rem; color: #4b5563; padding-left: 1.25rem;">
                ${program.exclusions.map(exc => `<li>${exc}</li>`).join("")}
              </ul>
            </div>
          </section>

          ${program.operatorQuestions && program.operatorQuestions.length ? `
            <section style="background: #fffbeb; border: 1px solid #fde68a; border-radius: 12px; padding: 1.25rem; margin-bottom: 2rem;">
              <h3 style="color: #92400e; margin: 0 0 0.5rem 0; font-size: 1.05rem;">
                Dunecamps Direct Operator Verification
              </h3>
              ${program.operatorQuestions.map(q => `
                <div style="margin-top: 0.5rem;">
                  <strong style="color: #78350f;">${q.issue}:</strong>
                  <p style="margin: 0.25rem 0 0 0; color: #92400e; font-size: 0.9rem;">${q.clarification}</p>
                </div>
              `).join("")}
            </section>
          ` : ""}

          <section style="margin-bottom: 2rem;">
            <h2 style="font-size: 1.35rem; font-family: Georgia, serif; color: #0B132B; margin-bottom: 0.75rem;">
              Good to Know Before You Go
            </h2>
            <p style="font-size: 0.9rem; color: #374151;"><strong>Meeting:</strong> ${program.goodToKnow.meetingLocation} (${program.goodToKnow.meetingTime})</p>
            <p style="font-size: 0.9rem; color: #374151;"><strong>Luggage:</strong> ${program.goodToKnow.luggagePolicy}</p>
            <p style="font-size: 0.9rem; color: #374151;"><strong>Connectivity:</strong> ${program.goodToKnow.connectivity}</p>
          </section>

          <footer style="margin-top: 3rem; padding-top: 1.5rem; border-top: 1px solid #e5e7eb; font-size: 0.85rem; color: #9ca3af;">
            <p>© 2026 Dunecamps · Morocco's physically inspected desert network.</p>
          </footer>
        </article>
      </div>
    `;

    modifiedHtml = modifiedHtml.replace('<div id="root"></div>', semanticBody);
    return modifiedHtml;
  }

  // 2. Foum Zguid Destination Hub (/destinations/foum-zguid)
  if (cleanPath === "/destinations/foum-zguid") {
    const fzTitle = "Foum Zguid & Erg Chegaga Desert Camps | Dunecamps Verified";
    const fzDesc = "Discover verified desert camps in Foum Zguid, the authentic gateway to Lake Iriki and the towering dunes of Erg Chegaga. Physically inspected, direct rates.";

    modifiedHtml = applySeoHead(modifiedHtml, {
      title: fzTitle,
      description: fzDesc,
      canonicalUrl: pageUrl,
    });

    const fzSemantic = `
      <div id="root">
        <main class="ssr-pre-rendered" style="max-width: 1100px; margin: 0 auto; padding: 2rem 1.5rem; font-family: system-ui, -apple-system, sans-serif; color: #0B132B;">
          <header style="margin-bottom: 2rem;">
            <h1 style="font-size: 2.5rem; font-family: Georgia, serif; margin: 0 0 1rem 0;">Foum Zguid: The Wild Gateway to Erg Chegaga & Lake Iriki</h1>
            <p style="font-size: 1.1rem; line-height: 1.6; color: #4b5563;">
              Unlike overcrowded desert hubs, Foum Zguid provides pristine off-road access to Morocco's most expansive sand dunes. Explore Lake Iriki dry salt flats, Devonian fossil beds, and authentic Berber camps.
            </p>
          </header>
          <section style="margin-bottom: 2rem;">
            <h2 style="font-size: 1.5rem; font-family: Georgia, serif;">Verified Erg Chegaga Programs from Foum Zguid</h2>
            <ul style="line-height: 1.8;">
              ${STRUCTURED_PROGRAMS.map(p => `
                <li>
                  <a href="${p.path}" style="color: #BA7517; font-weight: bold;">${p.title}</a> — ${p.durationLabel} (${p.pricePerPerson} €/pers)
                  <p style="margin: 0.25rem 0 0.75rem 0; font-size: 0.9rem; color: #4b5563;">${p.editorialSummary}</p>
                </li>
              `).join("")}
            </ul>
          </section>
        </main>
      </div>
    `;

    modifiedHtml = modifiedHtml.replace('<div id="root"></div>', fzSemantic);
    return modifiedHtml;
  }

  // 3. Other Destination Hubs (/destinations/:id)
  const destMeta: Record<string, { title: string; desc: string; heading: string }> = {
    merzouga: {
      title: "Merzouga Luxury Desert Camps & Erg Chebbi Tours | Dunecamps",
      desc: "Explore physically inspected luxury desert camps in Merzouga and Erg Chebbi dunes. Direct verified rates, private en-suite tents, zero touts.",
      heading: "Merzouga & Erg Chebbi Verified Desert Camps",
    },
    zagora: {
      title: "Zagora Desert Camps & Draa Valley Expeditions | Dunecamps",
      desc: "Book verified authentic Berber desert camps in Zagora and the Draa Valley. Physically inspected lodges and private desert tours.",
      heading: "Zagora & Draa Valley Verified Desert Camps",
    },
    agafay: {
      title: "Agafay Stone Desert Luxury Glamping Near Marrakech | Dunecamps",
      desc: "Discover boutique stone-desert glamping camps in Agafay, 45 minutes from Marrakech, with Atlas Mountain views and verified hospitality.",
      heading: "Agafay Stone Desert Luxury Camps",
    },
    mhamid: {
      title: "M'Hamid El Ghizlane Desert Camps & Erg Chigaga | Dunecamps",
      desc: "Stay in verified Sahrawi desert camps starting from M'Hamid El Ghizlane, the Draa oasis gateway to Erg Chigaga dunes.",
      heading: "M'Hamid El Ghizlane Verified Desert Camps",
    },
    ouarzazate: {
      title: "Ouarzazate Desert Kasbah Lodges & Glamping | Dunecamps",
      desc: "Explore verified boutique desert lodges and historic Kasbah glamping retreats around Ouarzazate, Morocco.",
      heading: "Ouarzazate Desert Kasbah Lodges",
    },
  };

  if (cleanPath.startsWith("/destinations/")) {
    const destId = cleanPath.replace("/destinations/", "");
    const info = destMeta[destId];
    if (info) {
      modifiedHtml = applySeoHead(modifiedHtml, {
        title: info.title,
        description: info.desc,
        canonicalUrl: pageUrl,
      });
      const destSemantic = `
        <div id="root">
          <main class="ssr-pre-rendered" style="max-width: 1100px; margin: 0 auto; padding: 2rem 1.5rem; font-family: system-ui, -apple-system, sans-serif; color: #0B132B;">
            <h1 style="font-size: 2.25rem; font-family: Georgia, serif;">${info.heading}</h1>
            <p style="font-size: 1.1rem; color: #4b5563; line-height: 1.6;">${info.desc}</p>
          </main>
        </div>
      `;
      return modifiedHtml.replace('<div id="root"></div>', destSemantic);
    }
  }

  // 4. Camp Detail Pages (/camps/:slug)
  if (cleanPath.startsWith("/camps/")) {
    const slug = cleanPath.replace("/camps/", "");
    const camp = mockCamps.find(c => c.slug.toLowerCase() === slug);
    if (camp) {
      const campTitle = `${camp.name} | Verified Desert Sanctuary | Dunecamps`;
      const campDesc = camp.description_en;
      modifiedHtml = applySeoHead(modifiedHtml, {
        title: campTitle,
        description: campDesc,
        canonicalUrl: pageUrl,
      });
      const campSemantic = `
        <div id="root">
          <main class="ssr-pre-rendered" style="max-width: 1100px; margin: 0 auto; padding: 2rem 1.5rem; font-family: system-ui, -apple-system, sans-serif; color: #0B132B;">
            <h1 style="font-size: 2.25rem; font-family: Georgia, serif;">${camp.name}</h1>
            <p style="color: #BA7517; font-weight: bold;">From ${camp.price_per_night} ${camp.currency}/night · Verified ${camp.destination}</p>
            <p style="font-size: 1.05rem; color: #374151; line-height: 1.6;">${campDesc}</p>
          </main>
        </div>
      `;
      return modifiedHtml.replace('<div id="root"></div>', campSemantic);
    }
  }

  // 5. Tour Detail Pages (/tours/:slug)
  if (cleanPath.startsWith("/tours/")) {
    const slug = cleanPath.replace("/tours/", "");
    const tour = tours.find(t => t.slug.toLowerCase() === slug);
    if (tour) {
      const tourTitle = `${tour.title} | Dunecamps`;
      modifiedHtml = applySeoHead(modifiedHtml, {
        title: tourTitle,
        description: tour.description,
        canonicalUrl: pageUrl,
      });
      const tourSemantic = `
        <div id="root">
          <main class="ssr-pre-rendered" style="max-width: 1100px; margin: 0 auto; padding: 2rem 1.5rem; font-family: system-ui, -apple-system, sans-serif; color: #0B132B;">
            <h1 style="font-size: 2.25rem; font-family: Georgia, serif;">${tour.title}</h1>
            <p style="color: #BA7517; font-weight: bold;">${tour.duration} · ${tour.price} € · Starting from ${tour.start_city}</p>
            <p style="font-size: 1.05rem; color: #374151; line-height: 1.6;">${tour.description}</p>
          </main>
        </div>
      `;
      return modifiedHtml.replace('<div id="root"></div>', tourSemantic);
    }
  }

  // 6. Static Editorial & Utility Pages
  const staticPages: Record<string, { title: string; desc: string; heading: string }> = {
    "/compare": {
      title: "Compare Morocco Desert Regions: Merzouga vs Zagora vs Agafay vs Foum Zguid | Dunecamps",
      desc: "Side-by-side comparison of dune height, travel time, crowd levels, and desert experiences across Merzouga, Zagora, Agafay, and Foum Zguid.",
      heading: "Compare Morocco's Desert Regions",
    },
    "/scam-guide": {
      title: "Morocco Desert Scam Prevention Guide | Dunecamps Verified",
      desc: "How to avoid fake luxury camp listings, hidden transport surcharges, and unverified desert touts in Morocco.",
      heading: "Morocco Desert Scam Prevention Guide",
    },
    "/partners": {
      title: "Partner With Dunecamps | Verified Desert Camp Network",
      desc: "Apply for physical inspection and direct listing on Dunecamps for verified Moroccan desert camps and eco-lodges.",
      heading: "Partner With Dunecamps",
    },
  };

  if (staticPages[cleanPath]) {
    const page = staticPages[cleanPath];
    modifiedHtml = applySeoHead(modifiedHtml, {
      title: page.title,
      description: page.desc,
      canonicalUrl: pageUrl,
    });
    return modifiedHtml.replace(
      '<div id="root"></div>',
      `<div id="root"><main class="ssr-pre-rendered" style="max-width: 1100px; margin: 0 auto; padding: 2rem 1.5rem; font-family: system-ui, -apple-system, sans-serif; color: #0B132B;"><h1>${page.heading}</h1><p>${page.desc}</p></main></div>`
    );
  }

  if (cleanPath.startsWith("/book/")) {
    modifiedHtml = applySeoHead(modifiedHtml, {
      title: "Complete Your Reservation | Dunecamps",
      description: "Secure direct reservation request for verified Moroccan desert camps.",
      canonicalUrl: pageUrl,
      robots: "noindex, nofollow",
    });
    return modifiedHtml;
  }

  // 7. Default Homepage Pre-rendering
  modifiedHtml = applySeoHead(modifiedHtml, {
    canonicalUrl: pageUrl,
  });

  const homeSemantic = `
    <div id="root">
      <main class="ssr-pre-rendered" style="max-width: 1100px; margin: 0 auto; padding: 2rem 1.5rem; font-family: system-ui, -apple-system, sans-serif; color: #0B132B;">
        <header style="margin-bottom: 2rem; text-align: center;">
          <h1 style="font-size: 2.5rem; font-family: Georgia, serif; margin: 0 0 1rem 0;">Dunecamps — Morocco's Verified Desert Network</h1>
          <p style="font-size: 1.15rem; line-height: 1.6; color: #4b5563; max-width: 800px; margin: 0 auto;">
            Physically inspected luxury and authentic desert camps across Foum Zguid (Erg Chegaga), Merzouga (Erg Chebbi), Zagora (Draa Valley), and Agafay (Stone Desert).
          </p>
        </header>
        <section style="margin-top: 2rem;">
          <h2 style="font-size: 1.5rem; font-family: Georgia, serif;">Curated Erg Chegaga Expeditions from Foum Zguid</h2>
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 1.5rem; margin-top: 1rem;">
            ${STRUCTURED_PROGRAMS.map(p => `
              <div style="background: #faf7f2; border: 1px solid #e5e7eb; border-radius: 12px; padding: 1.25rem;">
                <h3 style="margin: 0 0 0.5rem 0;"><a href="${p.path}" style="color: #0B132B; text-decoration: none;">${p.title}</a></h3>
                <p style="color: #BA7517; font-weight: bold; margin: 0 0 0.5rem 0;">${p.durationLabel} · From ${p.pricePerPerson} €</p>
                <p style="font-size: 0.85rem; color: #6b7280; margin: 0;">${p.cardHighlights.join(" • ")}</p>
              </div>
            `).join("")}
          </div>
        </section>
      </main>
    </div>
  `;

  modifiedHtml = modifiedHtml.replace('<div id="root"></div>', homeSemantic);
  return modifiedHtml;
}

// Conditionally start dev/production serving block if not on Vercel serverless
async function startServer() {
  let vite: ViteDevServer | null = null;

  if (process.env.NODE_ENV !== "production") {
    vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "custom",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath, { index: false }));
  }

  // Unified HTML Route Handler with 301 canonical redirects, dynamic SEO, and pre-rendered HTML
  app.get("*", async (req, res, next) => {
    // If it's an API route or file with an extension, pass through
    if (req.path.startsWith("/api") || path.extname(req.path)) {
      return next();
    }

    // Redirect bare apex domain (dunecamps.com) to canonical www.dunecamps.com
    if (req.hostname === "dunecamps.com") {
      const canonicalPath = getCanonicalPath(req.path);
      const queryIdx = req.originalUrl.indexOf("?");
      const query = queryIdx >= 0 ? req.originalUrl.slice(queryIdx) : "";
      return res.redirect(301, `${SITE_ORIGIN}${canonicalPath}${query}`);
    }

    // Redirect duplicate alias paths or trailing slashes to single canonical path
    const rawNormalized = normalizePathname(req.path);
    const canonicalPath = getCanonicalPath(req.path);
    if (req.path !== canonicalPath || rawNormalized !== canonicalPath) {
      const queryIdx = req.originalUrl.indexOf("?");
      const query = queryIdx >= 0 ? req.originalUrl.slice(queryIdx) : "";
      return res.redirect(301, `${canonicalPath}${query}`);
    }

    try {
      let rawTemplate = "";
      if (process.env.NODE_ENV !== "production" && vite) {
        const indexPath = path.join(process.cwd(), "index.html");
        rawTemplate = await fs.promises.readFile(indexPath, "utf-8");
        rawTemplate = await vite.transformIndexHtml(req.originalUrl, rawTemplate);
      } else {
        const distIndexPath = path.join(process.cwd(), "dist", "index.html");
        rawTemplate = await fs.promises.readFile(distIndexPath, "utf-8");
      }

      const preRenderedHtml = renderPreRenderedHtml(req.path, rawTemplate);
      res.status(200).set({ "Content-Type": "text/html" }).end(preRenderedHtml);
    } catch (e) {
      if (vite) vite.ssrFixStacktrace(e as Error);
      next(e);
    }
  });

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Dunecamps Server running on http://localhost:${PORT}`);
  });
}

if (!process.env.VERCEL) {
  startServer();
}

export default app;
