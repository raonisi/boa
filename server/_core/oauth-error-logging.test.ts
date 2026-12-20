import { AxiosError, AxiosHeaders } from "axios";
import type { Express, Request, RequestHandler, Response } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exchangeGoogleCalendarAuthCode } from "../googleCalendarClient";
import { registerOAuthRoutes } from "./oauth";
import { sdk } from "./sdk";

vi.mock("../db", () => ({ createActivityLog: vi.fn() }));
vi.mock("../googleCalendarClient", () => ({
  exchangeGoogleCalendarAuthCode: vi.fn(),
}));
vi.mock("../googleCalendarSync", () => ({
  storeGoogleCalendarRefreshToken: vi.fn(),
}));
vi.mock("./env", () => ({ ENV: {} }));
vi.mock("./googleLoginFlow", () => ({
  GoogleLoginError: class extends Error {},
  completeGoogleLoginWithUserInfo: vi.fn(),
}));
vi.mock("./sdk", () => ({
  sdk: {
    exchangeGoogleCodeForToken: vi.fn(),
    authenticateRequest: vi.fn(),
  },
}));

const dummy = {
  code: "dummy-authorization-code",
  secret: "dummy-client-secret",
  cookie: "dummy-session-cookie",
  authorization: "dummy-access-token",
  refresh: "dummy-refresh-token",
  message: "dummy-provider-error-detail",
  stack: "dummy-exception-stack",
};

function rejectedTokenRequest(providerError: string) {
  const headers = new AxiosHeaders({
    Cookie: dummy.cookie,
    Authorization: `Bearer ${dummy.authorization}`,
  });
  const config = {
    headers,
    data: `code=${dummy.code}&client_secret=${dummy.secret}`,
  };
  const error = new AxiosError(
    dummy.message,
    "ERR_BAD_REQUEST",
    config,
    {
      responseText: dummy.refresh,
    },
    {
      data: { error: providerError, error_description: dummy.message },
      status: 400,
      statusText: "Bad Request",
      headers: {},
      config,
    }
  );
  error.stack = dummy.stack;
  return error;
}

async function invokeCallback(flow: "login" | "calendar") {
  const routes = new Map<string, RequestHandler>();
  registerOAuthRoutes({
    get: (path: string, handler: RequestHandler) => routes.set(path, handler),
  } as unknown as Express);

  const origin = "http://127.0.0.1:3000";
  const path =
    flow === "login"
      ? "/api/oauth/callback"
      : "/api/oauth/google-calendar/callback";
  const redirectState = Buffer.from(origin + path).toString("base64");
  const req = {
    protocol: "http",
    query: {
      code: dummy.code,
      state: flow === "login" ? redirectState : `calendar:${redirectState}`,
    },
    headers: { host: "127.0.0.1:3000", cookie: dummy.cookie },
    socket: {},
  } as unknown as Request;
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };

  await routes.get(path)!(req, res as unknown as Response, vi.fn());
  return res;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("OAuth callback error logging", () => {
  it("logs only the status and known Google error for a rejected login exchange", async () => {
    vi.mocked(sdk.exchangeGoogleCodeForToken).mockRejectedValueOnce(
      rejectedTokenRequest("invalid_grant")
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await invokeCallback("login");

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: "Google OAuth callback failed",
    });
    expect(log.mock.calls).toEqual([
      [
        "[OAuth] Google callback failed",
        {
          flow: "login",
          category: "upstream_http",
          status: 400,
          providerError: "invalid_grant",
        },
      ],
    ]);
  });

  it("omits unrecognized provider data from Calendar exchange errors", async () => {
    vi.mocked(sdk.authenticateRequest).mockResolvedValueOnce({
      role: "branch_admin",
      accountStatus: "active",
    } as Awaited<ReturnType<typeof sdk.authenticateRequest>>);
    vi.mocked(exchangeGoogleCalendarAuthCode).mockRejectedValueOnce(
      rejectedTokenRequest(dummy.authorization)
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await invokeCallback("calendar");

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: "Google Calendar OAuth callback failed",
    });
    expect(log.mock.calls).toEqual([
      [
        "[OAuth] Google callback failed",
        {
          flow: "calendar",
          category: "upstream_http",
          status: 400,
        },
      ],
    ]);
  });

  it("classifies a provider timeout without retaining anything from the exception", async () => {
    vi.mocked(sdk.exchangeGoogleCodeForToken).mockRejectedValueOnce(
      new AxiosError(dummy.message, "ETIMEDOUT")
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await invokeCallback("login");

    expect(log.mock.calls).toEqual([
      [
        "[OAuth] Google callback failed",
        {
          flow: "login",
          category: "upstream_timeout",
        },
      ],
    ]);
  });

  it("does not serialize an unexpected exception, including its cause", async () => {
    vi.mocked(sdk.exchangeGoogleCodeForToken).mockRejectedValueOnce(
      new Error(dummy.message, { cause: rejectedTokenRequest(dummy.secret) })
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await invokeCallback("login");

    expect(log.mock.calls).toEqual([
      [
        "[OAuth] Google callback failed",
        {
          flow: "login",
          category: "unexpected",
        },
      ],
    ]);
  });
});
