import "dotenv/config";

const endpoint = URL.parse(process.env.HRMS_JOB_URL || "");
const secret = process.env.CRON_SECRET;
if (!endpoint || !secret || secret.length < 24
  || (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && ["localhost", "127.0.0.1"].includes(endpoint.hostname)))) {
  console.error("Set a valid HRMS_JOB_URL and CRON_SECRET.");
  process.exitCode = 1;
} else {
  try {
    for (let page = 0; page < 100; page++) {
      const response = await fetch(endpoint, {
        headers: { Authorization: `Bearer ${secret}` },
        redirect: "error",
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) throw new Error("Job attempt failed");
      const { completed } = await response.json();
      if (completed) {
        console.log("Daily HRMS jobs completed.");
        break;
      }
      if (page === 99) throw new Error("Batch limit reached");
    }
  } catch {
    console.error("Daily jobs paused. Retry the same day's run to resume.");
    process.exitCode = 1;
  }
}
