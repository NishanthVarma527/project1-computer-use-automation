import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { URLSearchParams } from "node:url";

interface DemoMember {
  name: string;
  memberSince: string;
  savings: string;
  checking: string;
  status: string;
}

const demoMembers: Record<string, DemoMember> = {
  "1001": {
    name: "Ada Rivers",
    memberSince: "2018",
    savings: "$4,825.17",
    checking: "$1,204.09",
    status: "Active"
  },
  "1002": {
    name: "Marcus Stone",
    memberSince: "2021",
    savings: "$925.40",
    checking: "$310.22",
    status: "Active"
  },
  "7000": {
    name: "Slow Load Fixture",
    memberSince: "2024",
    savings: "$77.00",
    checking: "$18.50",
    status: "Active"
  }
};

function shell(title: string, content: string, script = ""): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title} - Northstar Core</title>
    <style>
      :root { color-scheme: light; font-family: Arial, Helvetica, sans-serif; }
      body { margin: 0; background: #d8dde4; color: #1c2734; }
      .topbar { background: #17365d; color: white; padding: 9px 18px; border-bottom: 4px solid #d5a82f; }
      .topbar strong { letter-spacing: .04em; }
      .workspace { width: 820px; margin: 24px auto; background: #f7f8fa; border: 1px solid #758397; box-shadow: 0 2px 8px #0002; }
      .menu { background: #e6eaf0; border-bottom: 1px solid #9aa6b5; padding: 8px 14px; font-size: 13px; }
      .content { padding: 22px; }
      .notice { padding: 10px 12px; margin-bottom: 16px; border: 1px solid #aab4c0; background: #fff; }
      .notice.error { border-color: #a44141; background: #fff1f1; color: #7a2020; }
      .notice.warning { border-color: #b48813; background: #fff9dc; color: #684e08; }
      table.form-grid { width: 100%; border-collapse: collapse; background: white; border: 1px solid #aab4c0; }
      .form-grid th { width: 190px; text-align: right; padding: 14px; background: #edf0f4; border-right: 1px solid #c1c8d0; }
      .form-grid td { padding: 14px; }
      input { width: 280px; padding: 7px; border: 1px inset #8190a3; font: inherit; }
      button, .button-link { display: inline-block; padding: 7px 16px; border: 1px solid #566579; background: #e9edf2; color: #17283d; font-weight: 600; text-decoration: none; cursor: pointer; }
      .actions { margin-top: 16px; text-align: right; }
      .member-table { width: 100%; border-collapse: collapse; background: white; }
      .member-table th, .member-table td { border: 1px solid #9faab7; padding: 10px; text-align: left; }
      .member-table th { width: 220px; background: #edf0f4; }
      .balance { font: bold 18px Georgia, serif; }
      .footer { color: #586474; font-size: 12px; padding: 14px 22px; border-top: 1px solid #c8ced6; }
      dialog { border: 2px solid #52647a; box-shadow: 0 6px 24px #0005; width: 430px; }
      dialog::backdrop { background: #18233277; }
    </style>
  </head>
  <body>
    <div class="topbar"><strong>NORTHSTAR CORE 7.4</strong> &nbsp;|&nbsp; MEMBER SERVICING</div>
    <main class="workspace">
      <nav class="menu">Inquiry &gt; Member Search &nbsp; | &nbsp; Signed in as DEMO_OPERATOR</nav>
      <section class="content">${content}</section>
      <footer class="footer">Training environment - synthetic records only - no real financial data</footer>
    </main>
    ${script}
  </body>
</html>`;
}

function searchPage(message = ""): string {
  const notice = message
    ? `<div class="notice error" role="alert">${message}</div>`
    : `<div class="notice">Enter a synthetic member identifier to open the member profile.</div>`;

  return shell(
    "Member Search",
    `<h1>Member Search</h1>
     ${notice}
     <form method="post" action="/members/search">
       <table class="form-grid" aria-label="Member lookup form">
         <tr>
           <th><label for="member-number-field">Member number</label></th>
           <td><input id="member-number-field" name="memberNumber" autocomplete="off" inputmode="numeric"></td>
         </tr>
       </table>
       <div class="actions"><button type="submit">Find member</button></div>
     </form>
     <p><small>Demo values: 1001 (success), 4040 (not found), 7000 (slow load), 9000 (permission denial).</small></p>`
  );
}

function memberPage(memberNumber: string, member: DemoMember): string {
  const dialog = memberNumber === "1002"
    ? `<dialog open aria-label="Daily notice">
         <h2>Daily notice</h2>
         <p>Rates were refreshed overnight.</p>
         <form method="dialog"><button>Continue</button></form>
       </dialog>`
    : "";

  return shell(
    "Member Profile",
    `<h1>Member Profile</h1>
     <div class="notice" role="status">Member profile loaded successfully.</div>
     <table class="member-table" aria-label="Member profile">
       <tr><th>Member number</th><td>${memberNumber}</td></tr>
       <tr><th>Member name</th><td>${member.name}</td></tr>
       <tr><th>Status</th><td>${member.status}</td></tr>
       <tr><th>Member since</th><td>${member.memberSince}</td></tr>
       <tr><th>Savings balance</th><td><span class="balance">${member.savings}</span></td></tr>
       <tr><th>Checking balance</th><td><span class="balance">${member.checking}</span></td></tr>
     </table>
     <div class="actions"><a class="button-link" href="/">New search</a></div>
     ${dialog}`
  );
}

function slowPage(memberNumber: string): string {
  const destination = `/members/${encodeURIComponent(memberNumber)}?ready=1`;
  return shell(
    "Loading Member",
    `<h1>Member Search</h1>
     <div class="notice warning" role="status">Loading member record. Please wait...</div>
     <p>The legacy host is responding slowly. This page will retry automatically.</p>`,
    `<script>window.setTimeout(() => window.location.assign(${JSON.stringify(destination)}), 1200);</script>`
  );
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendHtml(response: ServerResponse, statusCode: number, html: string): void {
  response.writeHead(statusCode, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(html);
}

export async function startLegacyApp(port = 4173): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = createServer(async (request, response) => {
    const requestUrl = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);

    if (request.method === "GET" && requestUrl.pathname === "/") {
      sendHtml(response, 200, searchPage());
      return;
    }

    if (request.method === "POST" && requestUrl.pathname === "/members/search") {
      const form = new URLSearchParams(await readBody(request));
      const memberNumber = (form.get("memberNumber") ?? "").trim();

      if (!memberNumber) {
        sendHtml(response, 200, searchPage("A member number is required."));
        return;
      }

      response.writeHead(303, { location: `/members/${encodeURIComponent(memberNumber)}` });
      response.end();
      return;
    }

    const memberRoute = requestUrl.pathname.match(/^\/members\/([^/]+)$/);
    if (request.method === "GET" && memberRoute) {
      const memberNumber = decodeURIComponent(memberRoute[1] ?? "");

      if (memberNumber === "9000") {
        sendHtml(
          response,
          200,
          shell(
            "Access Denied",
            `<h1>Permission Denied</h1><div class="notice error" role="alert">Your operator role cannot view this member.</div>`
          )
        );
        return;
      }

      const member = demoMembers[memberNumber];
      if (!member) {
        sendHtml(
          response,
          200,
          shell(
            "No Match",
            `<h1>Member Search</h1>
             <div class="notice warning" role="status">No member matched that identifier.</div>
             <div class="actions"><a class="button-link" href="/">Return to search</a></div>`
          )
        );
        return;
      }

      if (memberNumber === "7000" && requestUrl.searchParams.get("ready") !== "1") {
        sendHtml(response, 200, slowPage(memberNumber));
        return;
      }

      sendHtml(response, 200, memberPage(memberNumber, member));
      return;
    }

    sendHtml(response, 404, shell("Not Found", "<h1>Application error</h1><p>The requested screen does not exist.</p>"));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    })
  };
}
