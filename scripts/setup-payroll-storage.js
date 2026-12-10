import "dotenv/config";
import { createPayrollStorage, payrollBucket } from "../src/work/payrollStorage.js";

try {
  await createPayrollStorage().ensurePrivateBucket();
  console.log(`Verified private PDF storage bucket: ${payrollBucket}`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
