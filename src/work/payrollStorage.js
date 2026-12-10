import { createHash } from "node:crypto";
import { HttpError } from "../http-error.js";
import { conflict, invalid } from "./shared.js";

export const payrollBucket = "hrms-payslips";
export const maxPayslipBytes = 5 * 1024 * 1024;
export const pdfType = "application/pdf";
const unavailable = () => new HttpError(503, "PAYROLL_STORAGE_UNAVAILABLE", "Payslip storage is unavailable");
const notConfigured = () => new HttpError(503, "PAYROLL_STORAGE_NOT_CONFIGURED",
  "Configure SUPABASE_URL and the server-only SUPABASE_SECRET_KEY in the backend, then restart it.");
const bucketMissing = () => new HttpError(503, "PAYROLL_BUCKET_MISSING",
  "The private payroll bucket is missing. Complete the Salary & Payroll storage setup in the backend README.");

export function createPayrollStorage(env = process.env, request = fetch) {
  function settings() {
    const url = URL.parse(env.SUPABASE_URL || "");
    const key = env.SUPABASE_SECRET_KEY;
    if (!key || key.startsWith("sb_publishable_") || !url || url.protocol !== "https:" || url.origin !== env.SUPABASE_URL.replace(/\/$/, "")) throw notConfigured();
    return { base: `${url.origin}/storage/v1`, headers: {
      apikey: key, ...(key.startsWith("sb_secret_") ? {} : { Authorization: `Bearer ${key}` }),
    } };
  }

  async function call(path, { method = "GET", body, missing = false } = {}) {
    const { base, headers } = settings();
    let response;
    try {
      response = await request(`${base}${path}`, {
        method, headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body && JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(12_000),
      });
    } catch {
      throw unavailable();
    }
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      const flags = [error?.code, error?.statusCode, error?.error, error?.message];
      const noBucket = flags.some((flag) => /^(?:NoSuchBucket|BucketNotFound|Bucket not found)$/i.test(flag || ""));
      const absent = response.status === 404 || flags.some((flag) => ["404", "NoSuchKey"].includes(String(flag)));
      if (path === `/bucket/${payrollBucket}` && missing && (absent || noBucket)) return null;
      if (noBucket) throw bucketMissing();
      if (missing && absent) return null;
      if ([401, 403].includes(response.status) || flags.some((flag) => ["401", "403", "AccessDenied"].includes(String(flag)))) {
        throw new HttpError(503, "PAYROLL_STORAGE_ACCESS_DENIED", "Supabase Storage rejected access. Check the backend secret key and Storage permissions.");
      }
      throw unavailable();
    }
    return response;
  }

  const pathFor = (key) => `${payrollBucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  return {
    async createUpload(key) {
      const path = `/object/upload/sign/${pathFor(key)}`;
      const data = await (await call(path, { method: "POST", body: {} })).json().catch(() => null);
      if (typeof data?.url !== "string") throw unavailable();
      const { base } = settings();
      const url = URL.parse(`${base}${data.url}`);
      if (!url || url.origin !== new URL(base).origin || url.pathname !== `/storage/v1${path}` || !url.searchParams.has("token")) throw unavailable();
      return url.href;
    },
    async read(key) {
      const response = await call(`/object/authenticated/${pathFor(key)}`, { missing: true });
      if (!response?.body) throw conflict("PAYSLIP_FILE_MISSING", "The payslip file is missing. Upload the PDF again.");
      if (response.headers.get("content-type")?.split(";")[0] !== pdfType) {
        await response.body.cancel();
        throw invalid("Upload a PDF file");
      }
      return response.body;
    },
    async remove(key) {
      await call(`/object/${payrollBucket}`, { method: "DELETE", body: { prefixes: [key] } });
    },
    async ensurePrivateBucket() {
      const response = await call(`/bucket/${payrollBucket}`, { missing: true });
      if (!response) {
        await call("/bucket", { method: "POST", body: {
          id: payrollBucket, name: payrollBucket, public: false, allowed_mime_types: [pdfType], file_size_limit: maxPayslipBytes,
        } });
        return;
      }
      const bucket = await response.json();
      if (bucket.public !== false || bucket.allowed_mime_types?.length !== 1 || bucket.allowed_mime_types[0] !== pdfType
        || Number(bucket.file_size_limit) !== maxPayslipBytes) {
        throw new Error("Configure the existing hrms-payslips bucket as private, PDF-only, with a 5 MiB file limit.");
      }
    },
  };
}

export async function verifyPayslipPdf(stream, expectedSize) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > expectedSize || bytes > maxPayslipBytes) throw invalid("The stored file size does not match the upload");
    chunks.push(chunk);
  }
  if (bytes !== expectedSize) throw invalid("The stored file size does not match the upload");
  const pdf = Buffer.concat(chunks, bytes);
  const footer = /startxref\s+(\d+)\s+%%EOF[\t\n\r\f ]*$/.exec(pdf.subarray(-4096).toString("latin1"));
  const offset = footer ? Number(footer[1]) : -1;
  const xref = offset >= 0 && offset < pdf.length ? pdf.subarray(offset, offset + 40).toString("latin1") : "";
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(pdf.subarray(0, 12).toString("latin1"))
    || !/^(?:xref\s|\d+\s+\d+\s+obj\b)/.test(xref)) throw invalid("The uploaded file is not a readable PDF");
  return createHash("sha256").update(pdf).digest("hex");
}
