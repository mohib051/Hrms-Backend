import { writeFile } from "node:fs/promises";
import { writeWorkbook } from "../src/spreadsheets/xlsx.js";

const output = process.argv[2];
if (!output?.toLowerCase().endsWith(".xlsx")) {
  console.error("Provide a new .xlsx path for the synthetic acceptance workbook.");
  process.exitCode = 1;
} else {
  const rows = [
    ["Synthetic acceptance timesheet"], [], [], [],
    ["Name", "Synthetic Employee", "", "Start date", "2026-04-01"],
    ["Company", "Example Organization", "", "End date", "2026-04-30"],
    ["Client", "Example Client"], ["Position", "Example Employee"], [],
    ["Day", "Date", "Task/Activity", "Total Hours", "Comments"],
  ];
  const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  for (let day = 1; day <= 30; day++) {
    const weekday = new Date(Date.UTC(2026, 3, day)).getUTCDay();
    const weekend = weekday === 0 || weekday === 6;
    let activity = weekend || day === 14 ? "Holiday" : "Synthetic activity";
    let hours = weekend || day === 14 ? 0 : 8;
    let comments = weekend ? "Weekend" : day === 14 ? "Example public holiday" : "";
    if (day === 18) hours = 8;
    if (day === 21) { hours = 4; comments = "Halfday"; }
    if (day >= 27) activity = "";
    rows.push([dayNames[weekday], `2026-04-${String(day).padStart(2, "0")}`, activity, hours, comments]);
  }
  rows.push([], [], ["Total Hours", "", "", 172], [], [], ["Signature / Date", "28/04/2025"]);
  await writeFile(output, writeWorkbook(rows), { flag: "wx" });
}
