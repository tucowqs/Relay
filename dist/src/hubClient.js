export class HubRequestError extends Error {
    status;
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}
export function createHubClient(hubUrl, token) {
    const base = new URL(hubUrl);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
    if (base.protocol !== "https:" && !(local && base.protocol === "http:")) {
        throw new Error("HUB_URL must be https:// (http:// is allowed only for localhost)");
    }
    return async function request(path, params, method = "POST") {
        const url = new URL(path, base);
        if (method === "GET") {
            for (const [k, v] of Object.entries(params))
                if (v !== undefined)
                    url.searchParams.set(k, String(v));
        }
        let res;
        try {
            res = await fetch(url, {
                method,
                headers: { Authorization: `Bearer ${token}`, ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
                body: method === "POST" ? JSON.stringify(params) : undefined,
                redirect: "error",
                signal: AbortSignal.timeout(20_000),
            });
        }
        catch {
            throw new HubRequestError(0, `Cannot reach the hub at ${base.origin}. The tunnel URL changes on restart; ask the host for the current one.`);
        }
        const data = await res.json().catch(() => null);
        if (!res.ok || !data) {
            const details = data?.details ? ` ${JSON.stringify(data.details)}` : "";
            throw new HubRequestError(res.status, `${data?.error ?? `Hub returned HTTP ${res.status}`}${details}`);
        }
        return data;
    };
}
