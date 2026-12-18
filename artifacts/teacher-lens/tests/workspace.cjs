const { chromium } = require("playwright");
const assert = require("node:assert/strict");
(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const requests = [];
  await page.addInitScript(() => {
    localStorage.setItem(
      "k9-lens.auth",
      JSON.stringify({
        api_base: location.origin,
        token: "teacher-test",
        teacher_name: "Asha",
      }),
    );
    window.cameraCalls = 0;
    navigator.mediaDevices.getUserMedia = async () => {
      window.cameraCalls++;
      throw new Error("Test camera unavailable");
    };
  });
  await page.route("**/api/**", async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    requests.push({
      path: url.pathname,
      auth: req.headers().authorization,
      body: req.postData(),
    });
    let data = {};
    if (url.pathname.endsWith("/session")) data = { session: { id: 10 } };
    else if (url.pathname.endsWith("/classroom/context"))
      data = {
        current_period: null,
        upcoming_periods: [
          {
            period_id: 1,
            subject: "Biology",
            class_name: "Form 2",
            room: "B",
            start_minute: 600,
            end_minute: 640,
          },
        ],
      };
    else if (url.pathname.endsWith("/teacher/students"))
      data = {
        students: [{ student_id: "K9-001", name: "Neema", grade: "Form 2" }],
      };
    else if (url.pathname.endsWith("/summary"))
      data = {
        profile: {
          topics_strong: ["Reading"],
          topics_weak: ["Fractions"],
          attendance_rate: 95,
        },
        recent_papers: [],
      };
    else if (url.pathname.includes("/skills/students/"))
      data = {
        entitled: true,
        priority: [
          {
            skill_id: 7,
            name: "Choosing the right formula",
            subject: "Mathematics",
            mastery: 31,
            confidence: 62,
            trend: -8,
            dominant_error: "formula",
          },
        ],
        subjects: [
          {
            subject: "Mathematics",
            average: 48,
            skills: [
              { skill_id: 7, name: "Choosing the right formula", mastery: 31 },
            ],
          },
        ],
      };
    else if (url.pathname.includes("/curated-notes/"))
      data = {
        notes: [
          {
            id: 1,
            topic: "Fractions practice",
            body_markdown: "Practise halves.",
          },
        ],
      };
    else if (url.pathname.endsWith("/behavior/event"))
      data = { observation: { id: 1 } };
    else if (url.pathname.endsWith("/classroom/ask"))
      data = {
        answer: "Use a leaf for the activity.",
        provider: "ollama",
        model: "qwen",
      };
    else if (url.pathname.includes("/whisper/next"))
      return route.fulfill({ status: 204 });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(data),
    });
  });
  await page.goto("http://127.0.0.1:5178");
  await page.locator(".teacher-period").getByText("Biology", { exact: true }).waitFor();
  const originalViewport=page.viewportSize();
  for(const width of [320,375,430,780,1024]){
    await page.setViewportSize({width,height:812});
    const clipped=await page.evaluate(()=>Array.from(document.querySelectorAll(
      ".teacher-workspace, .teacher-nav, .teacher-nav button, .teacher-actions button, .teacher-hero, .teacher-device-copy"
    )).filter(el=>el.clientWidth && el.scrollWidth>el.clientWidth+2).map(el=>el.className||el.textContent));
    assert.deepEqual(clipped,[], "Horizontal overflow at "+width+"px");
  }
  if(originalViewport) await page.setViewportSize(originalViewport);
  assert.equal(
    await page.evaluate(() => window.cameraCalls),
    0,
    "Workspace should not start phone camera",
  );
  await page
    .getByRole("button", {
      name: "Open glasses settings",
    })
    .click();
  assert.equal(
    await page
      .getByLabel("Current server address", { exact: true })
      .inputValue(),
    "http://127.0.0.1:5178",
  );
  await page.getByRole("button", { name: "Test connection" }).click();
  await page.getByText(/Connected. Your school API accepted/).waitFor();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByRole("tab", { name: "Students", exact: true }).click();
  await page.getByLabel("Search students").fill("Neema");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByRole("button", { name: /Neema/ }).click();
  await page.getByText("Needs support: Fractions", { exact: true }).waitFor();
  // The skill map is the thing the subscription actually buys: not "48%"
  // but which skill, how weak, and why the marks are going.
  await page.getByText("Choosing the right formula").first().waitFor();
  await page.getByText(/31% · Mathematics · mostly formula/).waitFor();
  // A pending request must never disable the navigation. A teacher who
  // taps Students while Today is still loading has to be able to leave.
  assert.deepEqual(
    await page
      .getByRole("tab")
      .evaluateAll((els) => els.map((el) => el.disabled)),
    [false, false, false, false],
    "Navigation tabs must never be disabled by a request in flight",
  );
  await page
    .getByLabel("What did you observe?")
    .fill("Explained fractions to a classmate.");
  await page.getByRole("button", { name: "Save to school record" }).click();
  await page.getByText(/Observation saved/).waitFor();
  const saved = requests.find((r) => r.path.endsWith("/behavior/event"));
  assert.equal(JSON.parse(saved.body).student_code, "K9-001");
  assert.equal(saved.auth, "Bearer teacher-test");
  await page.getByRole("tab", { name: "Home", exact: true }).click();
  await page.getByRole("button", { name: /Ask K9/ }).click();
  await page
    .getByLabel("Question", { exact: true })
    .fill("Suggest an activity");
  await page.getByRole("button", { name: "Ask K9", exact: true }).click();
  await page.getByText("Use a leaf for the activity.").waitFor();
  await page.getByText("Source: ollama · qwen").waitFor();
  await page.getByRole("tab", { name: "Papers", exact: true }).click();
  await page.getByText(/No papers yet/).waitFor();
  await page
    .getByRole("button", {
      name: "Open glasses settings",
    })
    .click();
  await page.getByRole("button", { name: "Change school" }).click();
  await page.getByRole("button", { name: "Continue to K9 →", exact: true }).waitFor();
  assert.equal(
    await page.evaluate(() => localStorage.getItem("k9-lens.auth")),
    null,
  );
  assert.equal(
    await page.getByLabel("School server").inputValue(),
    "http://127.0.0.1:5178",
  );
  assert.deepEqual(errors, []);
  // Native protocol fixture: returning teachers reconnect without a button or credentials in JS.
  const nativePage = await browser.newPage({
    viewport: { width: 390, height: 844 },
  });
  await nativePage.addInitScript(() => {
    localStorage.setItem(
      "k9-lens.auth",
      JSON.stringify({
        api_base: location.origin,
        token: "native-teacher",
        teacher_name: "Asha",
      }),
    );
    window.nativeCalls = [];
    let enabled = true,
      connected = false,
      provider = null;
    window.KobeNative = {
      postMessage(raw) {
        const call = JSON.parse(raw);
        window.nativeCalls.push(call);
        let result = null;
        if (call.method === "info")
          result = {
            version: 1,
            providers: ["moyoung"],
            automaticMoYoung: enabled,
            connected,
            provider,
          };
        if (call.method === "connect") {
          connected = true;
          provider = "moyoung";
          result = {
            capabilities: {
              camera: true,
              display: true,
              speaker: true,
              speechSynthesis: true,
            },
          };
        }
        if (["pause", "forget"].includes(call.method)) {
          enabled = false;
          connected = false;
          provider = null;
        }
        if (call.method === "disconnect") {
          connected = false;
          provider = null;
        }
        setTimeout(
          () =>
            window.KobeNative.onmessage?.({
              data: JSON.stringify({ id: call.id, result }),
            }),
          0,
        );
      },
    };
  });
  await nativePage.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.includes("/whisper/next")) return route.fulfill({ status: 204 });
    return route.fulfill({
      json: path.endsWith("/session")
        ? { session: { id: 20 } }
        : { current_period: null, upcoming_periods: [] },
    });
  });
  await nativePage.goto("http://127.0.0.1:5178");
  await nativePage
    .getByText("MoYoung Glasses connected", { exact: true })
    .waitFor();
  assert.equal(
    await nativePage.evaluate(
      () =>
        window.nativeCalls.find((c) => c.method === "connect").params.automatic,
    ),
    true,
  );
  await nativePage
    .getByRole("button", {
      name: "Open glasses settings",
    })
    .click();
  await nativePage.getByLabel("Camera source").selectOption("");
  await nativePage
    .getByRole("button", { name: "Use phone camera", exact: true })
    .click();
  await nativePage.getByText(/automatic glasses connection paused/).waitFor();
  const connectionCount = await nativePage.evaluate(
    () => window.nativeCalls.filter((c) => c.method === "connect").length,
  );
  await nativePage.waitForTimeout(3500);
  assert.equal(
    await nativePage.evaluate(
      () => window.nativeCalls.filter((c) => c.method === "connect").length,
    ),
    connectionCount,
  );
  await nativePage.getByRole("button", { name: "Forget pairing" }).click();
  await nativePage.getByText(/Pairing removed/).waitFor();
  await nativePage
    .getByRole("button", { name: "Change school" })
    .click();
  await nativePage
    .getByRole("button", { name: "Continue to K9 →", exact: true })
    .waitFor();
  await nativePage.waitForFunction(
    () => window.nativeCalls.at(-1).method === "disconnect",
  );
  await nativePage.close();
  await browser.close();
  console.log(
    "PASS: mobile dashboard, camera gating, student summary, skill map, authenticated observation, AI source, empty activity, sign-out",
  );
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
