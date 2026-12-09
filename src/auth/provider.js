import { HttpError } from "../http-error.js";

export function createAuthProvider(env = process.env, request = fetch) {
  function baseUrl() {
    const url = URL.parse(env.SUPABASE_URL || "");
    if (!url || url.protocol !== "https:" || url.origin !== env.SUPABASE_URL.replace(/\/$/, "")) {
      throw new HttpError(503, "AUTH_UNAVAILABLE", "Authentication is unavailable");
    }
    return `${url.origin}/auth/v1`;
  }

  async function call(path, { token, admin = false, method = "GET", body, adminRejection } = {}) {
    const key = admin ? env.SUPABASE_SECRET_KEY : env.SUPABASE_PUBLISHABLE_KEY;
    const url = baseUrl();
    if (!key) throw new HttpError(503, "AUTH_UNAVAILABLE", "Authentication is unavailable");

    let response;
    try {
      response = await request(`${url}${path}`, {
        method,
        redirect: "error",
        headers: {
          apikey: key,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(admin && !key.startsWith("sb_secret_") ? { Authorization: `Bearer ${key}` } : {}),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new HttpError(503, "AUTH_UNAVAILABLE", "Authentication is unavailable");
    }

    if (!response.ok) {
      if (!admin && [400, 401, 403].includes(response.status)) {
        throw new HttpError(401, "INVALID_TOKEN", "Sign in again");
      }
      if (admin && [400, 409, 422].includes(response.status)) {
        if (adminRejection) throw adminRejection;
        throw new HttpError(409, "INVITE_REJECTED", "The identity provider rejected the request");
      }
      throw new HttpError(503, "AUTH_UNAVAILABLE", "Authentication is unavailable");
    }

    return response.json();
  }

  return {
    async verify(token) {
      // Supabase validates the exact token before any decoded claims are trusted.
      const user = await call("/user", { token });
      let claims;
      try {
        claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
      } catch {
        throw new HttpError(401, "INVALID_TOKEN", "Sign in again");
      }
      if (claims.iss !== baseUrl() || ![claims.aud].flat().includes("authenticated")
        || claims.sub !== user.id || !Number.isFinite(claims.exp)
        || claims.exp <= Date.now() / 1000 || !user.email_confirmed_at || user.is_anonymous) {
        throw new HttpError(401, "INVALID_TOKEN", "Sign in again");
      }
      const methods = Array.isArray(claims.amr) ? claims.amr : [];
      const signInAt = Math.max(0, ...methods.filter((item) => ["password", "otp"].includes(item?.method)
        && Number.isSafeInteger(item.timestamp)).map(({ timestamp }) => timestamp));
      return { subject: user.id, email: user.email, aal: claims.aal, signInAt };
    },
    async invite(email) {
      const redirect = URL.parse(env.AUTH_CALLBACK_URL || "");
      if (!redirect || (redirect.protocol !== "https:"
        && !(redirect.protocol === "http:" && redirect.hostname === "localhost"))) {
        throw new HttpError(503, "AUTH_UNAVAILABLE", "Invitation callback is unavailable");
      }
      return call(`/invite?redirect_to=${encodeURIComponent(redirect.href)}`, {
        admin: true, method: "POST", body: { email },
      });
    },
    async ban(subject) {
      return call(`/admin/users/${encodeURIComponent(subject)}`, {
        admin: true, method: "PUT", body: { ban_duration: "876000h" },
      });
    },
    async unban(subject) {
      return call(`/admin/users/${encodeURIComponent(subject)}`, {
        admin: true, method: "PUT", body: { ban_duration: "none" },
      });
    },
    async getUser(subject) {
      return call(`/admin/users/${encodeURIComponent(subject)}`, { admin: true });
    },
    async createPasswordlessEmployee(email) {
      return call("/admin/users", { admin: true, method: "POST", body: { email, email_confirm: true } });
    },
    async confirmPasswordlessEmployee(subject) {
      return call(`/admin/users/${encodeURIComponent(subject)}`, {
        admin: true, method: "PUT", body: { email_confirm: true },
      });
    },
    async setDevEmployeePassword(subject, password) {
      return call(`/admin/users/${encodeURIComponent(subject)}`, {
        admin: true,
        method: "PUT",
        body: { password, email_confirm: true },
        adminRejection: new HttpError(422, "PASSWORD_REJECTED", "Supabase rejected the password. Check the project's password requirements."),
      });
    },
    async createDevEmployee(email, password) {
      return call("/admin/users", {
        admin: true,
        method: "POST",
        body: { email, password, email_confirm: true },
        adminRejection: new HttpError(422, "DEV_USER_REJECTED", "Supabase rejected the employee setup. Check the password policy or existing Auth account."),
      });
    },
  };
}
