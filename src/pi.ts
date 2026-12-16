// Minimal client for the Pi Platform API (https://api.minepi.com/v2).
// Server-to-Pi calls use "Authorization: Key <PI_API_KEY>"; /me uses the user's Bearer access token.

export interface PiUser {
  uid: string;
  username: string;
}

export interface PiPayment {
  identifier: string;
  user_uid: string;
  amount: number;
  memo: string;
  metadata: Record<string, unknown>;
  network?: string;
  status: {
    developer_approved: boolean;
    transaction_verified: boolean;
    developer_completed: boolean;
    cancelled: boolean;
    user_cancelled: boolean;
  };
  transaction: null | { txid: string; verified: boolean; _link: string };
}

export class PiApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export class PiClient {
  constructor(
    private base: string,
    private apiKey: string,
    private fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  private async call<T>(path: string, init: RequestInit & { auth?: string } = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", init.auth ?? `Key ${this.apiKey}`);
    if (init.body) headers.set("Content-Type", "application/json");
    const res = await this.fetcher(`${this.base.replace(/\/$/, "")}${path}`, { ...init, headers });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new PiApiError(res.status, `Pi API ${path} -> ${res.status} ${text.slice(0, 200)}`);
    }
    return (await res.json()) as T;
  }

  me(accessToken: string): Promise<PiUser> {
    return this.call<PiUser>("/v2/me", { auth: `Bearer ${accessToken}` });
  }

  getPayment(id: string): Promise<PiPayment> {
    return this.call<PiPayment>(`/v2/payments/${encodeURIComponent(id)}`);
  }

  approve(id: string): Promise<PiPayment> {
    return this.call<PiPayment>(`/v2/payments/${encodeURIComponent(id)}/approve`, { method: "POST" });
  }

  complete(id: string, txid: string): Promise<PiPayment> {
    return this.call<PiPayment>(`/v2/payments/${encodeURIComponent(id)}/complete`, {
      method: "POST",
      body: JSON.stringify({ txid }),
    });
  }

  cancel(id: string): Promise<PiPayment> {
    return this.call<PiPayment>(`/v2/payments/${encodeURIComponent(id)}/cancel`, { method: "POST" });
  }
}
