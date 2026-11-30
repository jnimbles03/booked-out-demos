import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shell = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>YepLock onboarding test</title></head>
<body><div id="root"></div>
<script type="module" src="/assets/main-Bv8iuZ_0.js"></script>
</body>
</html>`;

const QUERY_PHONE = "4805550199";
const ACCOUNT_PHONE = "4805550177";
const TYPED_PHONE_DIGITS = "4805550166";
const TYPED_PHONE = "480-555-0166";
const BUSINESS = "North Star Cleaning";

let server;
let baseUrl;
let browser;

function contentType(filePath) {
  if (filePath.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".json")) return "application/json; charset=utf-8";
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  return "application/octet-stream";
}

before(async () => {
  server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname.startsWith("/assets/")) {
        const relative = url.pathname.slice("/assets/".length);
        const filePath = path.resolve(root, "assets", relative);
        if (!filePath.startsWith(path.join(root, "assets") + path.sep)) {
          res.writeHead(403).end();
          return;
        }
        const body = await readFile(filePath);
        res.writeHead(200, { "content-type": contentType(filePath) });
        res.end(body);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(shell);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ channel: "chrome", headless: true });
});

after(async () => {
  await browser?.close();
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

function signedInUser(phone) {
  return {
    id: "user-onboard-test",
    role: "provider",
    needsOnboarding: true,
    providerId: null,
    isAdmin: false,
    phone,
  };
}

async function openOnboarding(search, user) {
  const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
  const setupBodies = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = request.url();
    if (request.method() === "POST" && url.includes("/api/providers/ensure-mine")) {
      setupBodies.push(JSON.parse(request.postData() || "{}"));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          providerId: "prov-test",
          businessName: BUSINESS,
          vertical: "house_cleaning",
        }),
      });
      return;
    }
    if (url.includes("/api/auth/me")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(user),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: "{}",
    });
  });
  const authSeen = page.waitForResponse(
    (response) => response.url().includes("/api/auth/me") && response.request().method() === "GET",
  );
  await page.goto(`${baseUrl}/booked-out-demos/provider/onboard${search}`, { waitUntil: "domcontentloaded" });
  await authSeen;
  return { page, setupBodies };
}

async function visibleButton(page, name) {
  const button = page.getByRole("button", { name }).locator("visible=true").last();
  await button.waitFor({ state: "visible" });
  return button;
}

async function finishFromDetails(page) {
  await visibleButton(page, "Next →").then((button) => button.click());
  await page.getByRole("heading", { name: "Who's on the team?" }).waitFor();
  await page.getByRole("button", { name: /Just me/ }).click();
  await visibleButton(page, "Next →").then((button) => button.click());
  await page.getByRole("heading", { name: "Where do you provide service?" }).waitFor();
  await visibleButton(page, "Next →").then((button) => button.click());
  await page.getByRole("heading", { name: "Your starter services" }).waitFor();
  await page.getByRole("button", { name: /Add \d+ services/ }).click();
  await page.getByRole("heading", { name: "Your text-to-book keyword" }).waitFor();
  await page.getByTestId("onboard-keyword-skip").click();
}

test("a phone query does not precheck SMS consent or get posted as an opt-in", async () => {
  const { page, setupBodies } = await openOnboarding(
    `?phone=${QUERY_PHONE}&vertical=house_cleaning`,
    signedInUser(null),
  );
  try {
    await page.getByRole("heading", { name: "Tell us about your business" }).waitFor();
    const phone = page.getByTestId("input-phone");
    const consent = page.getByTestId("sms-consent-checkbox");
    const phoneValue = await phone.inputValue();
    const consentChecked = await consent.isChecked();
    await page.getByTestId("input-business-name").fill(BUSINESS);
    await finishFromDetails(page);
    await page.waitForTimeout(300);
    const body = setupBodies.at(-1);
    assert.ok(body, "finishing onboarding must post the provider setup request");
    assert.equal(
      consentChecked,
      false,
      `SMS consent opened checked from ?phone= without a click; setup body ${JSON.stringify(body)}`,
    );
    assert.notEqual(
      phoneValue.replace(/\D/g, ""),
      QUERY_PHONE,
      "the phone query was copied into the form before the owner typed it",
    );
    assert.equal(body.smsConsent, false, `setup recorded consent: ${JSON.stringify(body)}`);
    assert.ok(
      body.phone == null || String(body.phone).replace(/\D/g, "") !== QUERY_PHONE,
      `setup posted the query phone: ${JSON.stringify(body)}`,
    );
    assert.equal(body.smsConsentText, null);
  } finally {
    await page.close();
  }
});

test("an account phone filled in before the details step does not count as SMS consent", async () => {
  const { page, setupBodies } = await openOnboarding("", signedInUser(ACCOUNT_PHONE));
  try {
    await page.getByRole("heading", { name: "What kind of business do you run?" }).waitFor();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.getByRole("button", { name: "House Cleaning" }).click();
    await visibleButton(page, "Next →").then((button) => button.click());
    await page.getByRole("heading", { name: "Tell us about your business" }).waitFor();
    const phone = page.getByTestId("input-phone");
    const consent = page.getByTestId("sms-consent-checkbox");
    await phone.waitFor();
    const phoneValue = await phone.inputValue();
    assert.equal(
      phoneValue.replace(/\D/g, ""),
      ACCOUNT_PHONE,
      "the details step was expected to show the account phone that the page already filled in",
    );
    const consentChecked = await consent.isChecked();
    await page.getByTestId("input-business-name").fill(BUSINESS);
    const next = await visibleButton(page, "Next →");
    const nextDisabled = await next.isDisabled();
    let body;
    if (!nextDisabled) {
      await finishFromDetails(page);
      await page.waitForTimeout(300);
      body = setupBodies.at(-1);
    }
    assert.equal(
      consentChecked,
      false,
      `account phone prechecked SMS consent; setup body ${JSON.stringify(body ?? null)}`,
    );
    if (body) {
      assert.equal(body.smsConsent, false, `setup recorded consent: ${JSON.stringify(body)}`);
      assert.equal(body.smsConsentText, null);
    } else {
      assert.equal(nextDisabled, true, "Next stayed available while consent was still unchecked");
    }
  } finally {
    await page.close();
  }
});

test("the owner can still opt in by typing a number and checking the box", async () => {
  const { page, setupBodies } = await openOnboarding("?vertical=house_cleaning", signedInUser(null));
  try {
    await page.getByRole("heading", { name: "Tell us about your business" }).waitFor();
    await page.getByTestId("input-business-name").fill(BUSINESS);
    await page.getByTestId("input-phone").fill(TYPED_PHONE_DIGITS);
    await page.getByTestId("sms-consent-checkbox").setChecked(true);
    await finishFromDetails(page);
    await page.waitForTimeout(300);
    const body = setupBodies.at(-1);
    assert.ok(body, "an explicit opt-in must still reach the provider setup request");
    assert.equal(body.smsConsent, true);
    assert.equal(String(body.phone).replace(/\D/g, ""), TYPED_PHONE_DIGITS);
    assert.match(String(body.smsConsentText), /I agree to receive SMS/);
    assert.equal(body.phone, TYPED_PHONE);
  } finally {
    await page.close();
  }
});

test("a number the owner typed cannot continue until they check SMS consent", async () => {
  const { page, setupBodies } = await openOnboarding("?vertical=house_cleaning", signedInUser(null));
  try {
    await page.getByRole("heading", { name: "Tell us about your business" }).waitFor();
    await page.getByTestId("input-business-name").fill(BUSINESS);
    const phone = page.getByTestId("input-phone");
    const consent = page.getByTestId("sms-consent-checkbox");
    await phone.fill(TYPED_PHONE_DIGITS);
    if (await consent.isChecked()) await consent.setChecked(false);
    const next = await visibleButton(page, "Next →");
    assert.equal(await next.isDisabled(), true);
    assert.equal(setupBodies.length, 0);
    await consent.setChecked(true);
    assert.equal(await next.isDisabled(), false);
  } finally {
    await page.close();
  }
});
