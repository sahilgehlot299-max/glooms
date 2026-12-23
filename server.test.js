import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const projectDirectory = path.dirname(fileURLToPath(import.meta.url));
let serverProcess;
let origin;

async function getOpenPort() {
    const socket = net.createServer();
    socket.listen(0, "127.0.0.1");
    await once(socket, "listening");
    const { port } = socket.address();
    await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
    return port;
}

before(async () => {
    const port = await getOpenPort();
    origin = `http://127.0.0.1:${port}`;
    const env = { ...process.env, PORT: String(port) };
    for (const name of [
        "SUPABASE_SERVICE_ROLE_KEY",
        "RAZORPAY_KEY_ID",
        "RAZORPAY_KEY_SECRET"
    ]) delete env[name];
    env.SUPABASE_URL = "https://glooms-test.supabase.co";
    env.SUPABASE_ANON_KEY = "test-anon-key";
    env.NEWSLETTER_TOKEN_SECRET = "newsletter-test-signing-secret";

    serverProcess = spawn(process.execPath, ["server.js"], {
        cwd: projectDirectory,
        env,
        stdio: "ignore",
        windowsHide: true
    });

    for (let attempt = 0; attempt < 60; attempt += 1) {
        if (serverProcess.exitCode !== null) throw new Error(`Server exited before it started (code ${serverProcess.exitCode}).`);
        try {
            await fetch(`${origin}/api/config`);
            return;
        } catch {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }
    serverProcess.kill();
    throw new Error("Server did not start in time.");
});

after(async () => {
    if (!serverProcess || serverProcess.exitCode !== null) return;
    serverProcess.kill();
    await Promise.race([
        once(serverProcess, "exit"),
        new Promise(resolve => setTimeout(resolve, 3000))
    ]);
});

test("store page and bottle images are served by the Node app", async () => {
    const page = await fetch(origin);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Secure GLOOMS checkout/);
    assert.match(html, /Log in \/ Sign up/);
    assert.match(html, /id="community-sign-up"/);
    assert.match(html, /Log in with WhatsApp/);
    assert.match(html, /id="community-whatsapp-login-form"/);
    assert.match(html, /channel: 'whatsapp'/);
    assert.match(html, /id="cart-address-form"/);
    assert.match(html, /id="shipping-address-1"/);
    assert.match(html, /\['cart-delivery-address', 'shipping-address-1'\]/);
    assert.match(html, /community-sign-out/);
    assert.match(html, /order-cart-whatsapp/);
    assert.match(html, /Order on WhatsApp/);

    const image = await fetch(`${origin}/1000082980-removebg-preview.png`);
    assert.equal(image.status, 200);
    assert.match(image.headers.get("content-type"), /image\/png/);
});

test("auth configuration is available without payment provider setup", async () => {
    const response = await fetch(`${origin}/api/config`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
        supabaseUrl: "https://glooms-test.supabase.co",
        supabaseAnonKey: "test-anon-key",
        razorpayKeyId: null
    });
});

test("invalid Supabase URLs return an actionable configuration error", async () => {
    const port = await getOpenPort();
    const invalidOrigin = `http://127.0.0.1:${port}`;
    const env = {
        ...process.env,
        PORT: String(port),
        SUPABASE_URL: "not-a-url",
        SUPABASE_ANON_KEY: "test-anon-key",
        NEWSLETTER_TOKEN_SECRET: "newsletter-test-signing-secret"
    };
    for (const name of ["SUPABASE_SERVICE_ROLE_KEY", "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET"]) {
        delete env[name];
    }

    const invalidConfigServer = spawn(process.execPath, ["server.js"], {
        cwd: projectDirectory,
        env,
        stdio: "ignore",
        windowsHide: true
    });

    try {
        for (let attempt = 0; attempt < 60; attempt += 1) {
            if (invalidConfigServer.exitCode !== null) {
                throw new Error(`Server exited before it started (code ${invalidConfigServer.exitCode}).`);
            }
            let response;
            try {
                response = await fetch(`${invalidOrigin}/api/config`);
            } catch {
                await new Promise(resolve => setTimeout(resolve, 100));
                continue;
            }
            if (response.status === 503) {
                assert.deepEqual(await response.json(), {
                    error: "SUPABASE_URL must be a valid HTTP or HTTPS URL, such as https://<project-ref>.supabase.co."
                });
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new Error("Invalid Supabase URL was not rejected.");
    } finally {
        if (invalidConfigServer.exitCode === null) {
            invalidConfigServer.kill();
            await Promise.race([
                once(invalidConfigServer, "exit"),
                new Promise(resolve => setTimeout(resolve, 3000))
            ]);
        }
    }
});

test("unknown API routes return JSON instead of the store HTML", async () => {
    const response = await fetch(`${origin}/api/missing`);
    assert.equal(response.status, 404);
    assert.match(response.headers.get("content-type"), /application\/json/);
    assert.deepEqual(await response.json(), { error: "API endpoint not found." });
});

test("newsletter unsubscribe links open the storefront confirmation UI", async () => {
    const response = await fetch(`${origin}/unsubscribe?token=example`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /newsletter-unsubscribe/);
});

test("Supabase seed includes all ten perfumes and image assets", async () => {
    const schema = await readFile(path.join(projectDirectory, "supabase", "schema.sql"), "utf8");
    const html = await readFile(path.join(projectDirectory, "glooms_scents_beyond_the_living.html"), "utf8");
    for (const productId of ["polo", "oud", "rose", "shanaya", "mix-fruit", "azaro", "velvet", "magnet", "vanilla", "four-bottle-combo"]) {
        assert.match(schema, new RegExp(`\\('${productId}',`));
    }
    for (const [productId, name] of [
        ["polo", "AZUREON"],
        ["oud", "NOIR OUD"],
        ["rose", "ROSÉ"],
        ["shanaya", "VESPER"],
        ["mix-fruit", "IGNIS"],
        ["azaro", "MALACHITE"],
        ["velvet", "SANGUINE"],
        ["magnet", "OBSIDIAN"],
        ["vanilla", "LUNARA"]
    ]) {
        assert.match(schema, new RegExp(`\\('${productId}', '${name}'`));
        assert.match(html, new RegExp(`>${name}<`));
    }
    assert.match(html, /id="product-details-overlay"/);
    for (const detail of [
        "The Crimson Obsession",
        "The Golden Temptation",
        "The Midnight Enigma",
        "The Absolute Darkness",
        "The Eternal Abyss",
        "The Forbidden Eden",
        "The Silent Moon",
        "The Royal Darkness",
        "The Eternal Romance",
        "OUD COLLECTION",
        "Smoky · Rich · Opulent",
        "An intense oriental fragrance built around deep oud wood, warm spices and luxurious amber.",
        "Saffron', 'Cardamom', 'Black Pepper', 'Bergamot",
        "Agarwood (Oud)', 'Rose', 'Incense', 'Cedarwood",
        "Cambodian Oud Accord",
        "ROSE COLLECTION",
        "Romantic · Delicate · Alluring",
        "A beautiful floral fragrance inspired by blooming roses.",
        "Lychee', 'Raspberry', 'Pink Pepper', 'Bergamot",
        "Bulgarian Rose', 'Turkish Rose', 'Peony', 'Jasmine",
        "Bulgarian Rose",
        "Royal, powerful, mysterious.",
        "Weddings, winter evenings, formal occasions and special events.",
        "Dates, celebrations, daytime luxury and special occasions."
    ]) {
        assert.ok(html.includes(detail), `Expected fragrance details to include "${detail}".`);
    }
    assert.match(html, /10 Manifestations/);
    assert.match(html, /4 × 10 ml · Total 40 ml/);
    assert.match(html, /₹299/);
    assert.match(html, /₹499/);
    assert.match(schema, /stock_quantity integer check \(stock_quantity is null or stock_quantity >= 0\)/);
    assert.match(schema, /create or replace function public\.replace_my_cart\(p_items jsonb\)/);
    assert.match(schema, /grant execute on function public\.replace_my_cart\(jsonb\) to authenticated;/);
    assert.match(schema, /'vanilla',[^\n]*, ''\)/);
    assert.doesNotMatch(schema, /'(?:Fresh|Woody|Floral|Fruity|Oriental|Gourmand)'/);
    assert.match(schema, /mini_original_price integer check \(mini_original_price is null or mini_original_price >= mini_price\)/);
    assert.equal((schema.match(/, 199, 199, 279, 279,/g) || []).length, 9);
    assert.doesNotMatch(html, /Mini · 10 ml|₹59/);
    assert.equal((html.match(/\(25 ml\)/g) || []).length, 9);
    assert.equal((html.match(/₹199 <s class="text-xs text-gray-500\/80">₹279<\/s>/g) || []).length, 9);
    assert.match(html, /text-gray-500\/80/);
    const server = await readFile(path.join(projectDirectory, "server.js"), "utf8");
    assert.match(server, /mini_original_price,original_price/);
    assert.match(server, /"mini", "large", "combo"/);
});

test("contact and newsletter reject invalid input before database access", async () => {
    const contact = await fetch(`${origin}/api/contact`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "A", email: "not-an-email", subject: "", message: "short" })
    });
    assert.equal(contact.status, 400);
    assert.match((await contact.json()).error, /valid name/i);

    const newsletter = await fetch(`${origin}/api/newsletter`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "not-an-email" })
    });
    assert.equal(newsletter.status, 400);
    assert.match((await newsletter.json()).error, /valid email/i);

    const unsubscribe = await fetch(`${origin}/api/newsletter/unsubscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "invalid-token" })
    });
    assert.equal(unsubscribe.status, 400);
    assert.match((await unsubscribe.json()).error, /unsubscribe link is invalid/i);

    const encodedEmail = Buffer.from("person@example.com").toString("base64url");
    const signature = crypto.createHmac("sha256", "newsletter-test-signing-secret").update(encodedEmail).digest("base64url");
    const validTokenResponse = await fetch(`${origin}/api/newsletter/unsubscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: `${encodedEmail}.${signature}` })
    });
    assert.equal(validTokenResponse.status, 503);
    assert.match((await validTokenResponse.json()).error, /service-role key/i);
});

test("admin product APIs require an authenticated administrator", async () => {
    const response = await fetch(`${origin}/api/admin/products`);
    assert.equal(response.status, 401);
    assert.match((await response.json()).error, /sign in/i);
});

test("order creation requires an authenticated customer", async () => {
    const response = await fetch(`${origin}/api/orders/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            items: [{ productId: "polo", quantity: 1 }],
            shippingAddress: {},
            paymentMethod: "cod"
        })
    });
    assert.equal(response.status, 401);
    assert.match((await response.json()).error, /verify your mobile number/i);
});

test("order endpoints reject requests from a different browser origin", async () => {
    const response = await fetch(`${origin}/api/orders/create`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Origin: "https://attacker.example"
        },
        body: JSON.stringify({})
    });
    assert.equal(response.status, 403);
});

test("private server and environment setup files are not served", async () => {
    for (const file of ["server.js", "package.json", ".env.example", "supabase/schema.sql"]) {
        const response = await fetch(`${origin}/${file}`);
        assert.equal(response.status, 404, `${file} should not be public`);
    }
});
