const crypto = require("crypto");

function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, {
    ...options,
    signal: controller.signal,
  }).finally(() => clearTimeout(timer));
}

function extractCandidateUrlsFromHtml(html, baseUrl) {
  const found = new Set();
  const text = String(html || "");

  const absRegex =
    /https?:\/\/[^"'\\\s<>()]+?(?:\.webp|\.png|\.jpg|\.jpeg|\.gif)(?:\?[^"'\\\s<>()]*)?/gi;
  let match;
  while ((match = absRegex.exec(text)) !== null) {
    const clean = match[0].replace(/&amp;/g, "&");
    if (!/logo|favicon|sprite|avatar|banner|icon/i.test(clean)) {
      found.add(clean);
    }
  }

  const relRegex =
    /(?:src|data-src|content)=["'](\/[^"'\s<>]+?(?:\.webp|\.png|\.jpg|\.jpeg|\.gif)(?:\?[^"'\s<>]*)?)["']/gi;
  while ((match = relRegex.exec(text)) !== null) {
    try {
      const full = new URL(match[1].replace(/&amp;/g, "&"), baseUrl).toString();
      if (!/logo|favicon|sprite|avatar|banner|icon/i.test(full)) {
        found.add(full);
      }
    } catch {
      // Ignorar URL inválida
    }
  }

  return Array.from(found);
}

async function loadStickersFromPackUrls(packUrls = [], maxTotal = 25) {
  const results = [];
  const seenHashes = new Set();

  for (const rawUrl of packUrls) {
    if (results.length >= maxTotal) break;
    const url = String(rawUrl || "").trim();
    if (!url) continue;

    try {
      const pageRes = await fetchWithTimeout(
        url,
        {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          },
        },
        8000
      );
      if (!pageRes.ok) continue;

      const html = await pageRes.text();
      const mediaUrls = extractCandidateUrlsFromHtml(html, url).slice(0, 12);

      for (const mediaUrl of mediaUrls) {
        if (results.length >= maxTotal) break;
        try {
          const imgRes = await fetchWithTimeout(
            mediaUrl,
            {
              headers: {
                Referer: url,
                "User-Agent":
                  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
              },
            },
            7000
          );
          if (!imgRes.ok) continue;

          const contentType = String(imgRes.headers.get("content-type") || "").toLowerCase();
          if (contentType && !contentType.startsWith("image/")) continue;

          const buffer = Buffer.from(await imgRes.arrayBuffer());
          if (buffer.length < 1500 || buffer.length > 1500000) continue;

          const hashId =
            "pack_" +
            crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 16);

          if (!seenHashes.has(hashId)) {
            seenHashes.add(hashId);
            results.push({ hashId, buffer });
          }
        } catch {
          // Continuar con la siguiente imagen del paquete
        }
      }
    } catch {
      // Si un sitio bloquea o tarda, seguir con el siguiente paquete
    }
  }

  return results;
}

module.exports = {
  loadStickersFromPackUrls,
};
