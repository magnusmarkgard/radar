const SMHI_WARNINGS_URL = "https://opendata-download-warnings.smhi.se/ibww/api/version/1/warning.json";

export default async function handler(request, response) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);

  try {
    const smhiResponse = await fetch(SMHI_WARNINGS_URL, {
      headers: {
        accept: "application/json",
      },
      signal: controller.signal,
    });

    if (!smhiResponse.ok) {
      response.status(smhiResponse.status).json({ error: "SMHI warnings unavailable" });
      return;
    }

    const warnings = await smhiResponse.json();
    response.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=900");
    response.status(200).json(warnings);
  } catch {
    response.status(503).json({ error: "SMHI warnings unavailable" });
  } finally {
    clearTimeout(timer);
  }
}
