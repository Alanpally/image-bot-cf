// Minimal GitHub REST double for the "real Worker + real D1" e2e lane.
//
// The Worker under test points `GITHUB_API_BASE` here (wrangler.e2e.jsonc), so
// every dashboard GitHub call is answered locally. Only the endpoints the
// dashboard touches are implemented; anything else is a loud 404 so an
// unexpected call fails the test instead of silently passing.
//
// State is intentionally mutable: the settings test flips `enabled` via D1,
// and the mock only needs to stay stable across reloads.
import { createServer } from "node:http";

const host = process.env.MOCK_GITHUB_HOST || "127.0.0.1";
const port = Number(process.env.MOCK_GITHUB_PORT || 4199);

const INSTALLATION_ID = 1;
const USER_ID = 777;

const REPOS = [
  { id: 101, full_name: "acme/site", private: false, default_branch: "main" },
  {
    id: 102,
    full_name: "acme/trigger",
    private: false,
    default_branch: "main",
  },
];

function repoByName(name) {
  return REPOS.find((repo) => repo.full_name === name) ?? null;
}

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

const server = createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${host}:${port}`);
  const path = url.pathname;
  const method = req.method || "GET";

  if (method === "GET" && path === "/health") return json(res, 200, { ok: true });

  // Installation tokens: the Worker's workflow path asks for one after the
  // manual-trigger hand-off. Any token string will do for the mock.
  if (
    method === "POST" &&
    new RegExp(`^/app/installations/${INSTALLATION_ID}/access_tokens$`).test(path)
  ) {
    return json(res, 201, {
      token: "e2e-installation-token",
      expires_at: "2099-01-01T00:00:00Z",
    });
  }

  if (method === "GET" && path === "/user/installations") {
    return json(res, 200, {
      total_count: 1,
      installations: [
        {
          id: INSTALLATION_ID,
          account: { id: USER_ID, login: "e2e-user" },
        },
      ],
    });
  }

  const reposOfInstallation = new RegExp(
    `^/user/installations/${INSTALLATION_ID}/repositories$`,
  );
  if (method === "GET" && reposOfInstallation.test(path)) {
    return json(res, 200, { total_count: REPOS.length, repositories: REPOS });
  }

  const installationOfRepo = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(
    path,
  );
  if (method === "GET" && installationOfRepo) {
    const fullName = `${decodeURIComponent(installationOfRepo[1])}/${decodeURIComponent(installationOfRepo[2])}`;
    if (!repoByName(fullName)) return json(res, 404, { message: "Not Found" });
    return json(res, 200, {
      id: INSTALLATION_ID,
      account: { id: USER_ID, login: "e2e-user" },
    });
  }

  const repoPath = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path);
  if (method === "GET" && repoPath) {
    const fullName = `${decodeURIComponent(repoPath[1])}/${decodeURIComponent(repoPath[2])}`;
    const repo = repoByName(fullName);
    if (!repo) return json(res, 404, { message: "Not Found" });
    return json(res, 200, repo);
  }

  console.warn(`[mock-github] unexpected ${method} ${path}`);
  return json(res, 404, { message: "Not Found" });
});

server.listen(port, host, () => {
  console.log(`mock GitHub listening on http://${host}:${port}`);
});
