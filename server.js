import "dotenv/config";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import nodemailer from "nodemailer";
import Razorpay from "razorpay";
import { createClient } from "@supabase/supabase-js";

const app = express();
const port = Number(process.env.PORT || 3000);
const appDirectory = path.dirname(fileURLToPath(import.meta.url));
let emailTransporter;

app.disable("x-powered-by");
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.tailwindcss.com", "https://cdn.jsdelivr.net", "https://unpkg.com", "https://checkout.razorpay.com"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
            styleSrcAttr: ["'unsafe-inline'"],
            fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
            imgSrc: ["'self'", "data:", "blob:", "https:"],
            connectSrc: ["'self'", "https://*.supabase.co", "https://*.razorpay.com", "https://api.razorpay.com", "https://api.cloudinary.com"],
            frameSrc: ["https://api.razorpay.com", "https://checkout.razorpay.com", "https://*.razorpay.com"],
            formAction: ["'self'", "https://api.razorpay.com"],
            objectSrc: ["'none'"],
            baseUri: ["'self'"]
        }
    },
    crossOriginEmbedderPolicy: false
}));
const webhookLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 120,
    standardHeaders: "draft-8",
    legacyHeaders: false
});

app.post("/api/webhooks/razorpay", webhookLimiter, express.raw({ type: "application/json", limit: "256kb" }), async (req, res, next) => {
    try {
        if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
            return res.status(503).json({ error: "Payment webhook is not configured." });
        }
        const signature = req.get("x-razorpay-signature") || "";
        const expectedSignature = crypto
            .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
            .update(req.body)
            .digest();
        let suppliedSignature;
        try {
            suppliedSignature = Buffer.from(signature, "hex");
        } catch {
            return res.status(400).json({ error: "Invalid webhook signature." });
        }
        if (suppliedSignature.length !== expectedSignature.length ||
            !crypto.timingSafeEqual(expectedSignature, suppliedSignature)) {
            return res.status(400).json({ error: "Invalid webhook signature." });
        }

        const event = JSON.parse(req.body.toString("utf8"));
        if (!["payment.failed", "payment.captured"].includes(event.event)) {
            return res.status(200).json({ received: true });
        }
        const payment = event.payload?.payment?.entity;
        if (!payment?.order_id || !payment?.id) {
            return res.status(400).json({ error: "Captured payment details are incomplete." });
        }

        const supabase = getSupabaseAdmin();
        if (event.event === "payment.failed") {
            const { data: failedOrder, error: failedLookupError } = await supabase
                .from("orders")
                .select("id,payment_status")
                .eq("razorpay_order_id", payment.order_id)
                .maybeSingle();
            if (failedLookupError) throw failedLookupError;
            if (failedOrder && failedOrder.payment_status === "created") {
                const { data: cancelledOrder, error: cancelError } = await supabase.rpc("cancel_order_and_release_stock", {
                    p_order_id: failedOrder.id
                });
                if (cancelError) throw cancelError;
                if (cancelledOrder) {
                    const { error: paymentUpdateError } = await supabase.from("orders")
                        .update({ payment_status: "failed" })
                        .eq("id", failedOrder.id)
                        .neq("payment_status", "paid");
                    if (paymentUpdateError) throw paymentUpdateError;
                }
            }
            return res.status(200).json({ received: true });
        }
        if (!Number.isInteger(payment.amount)) {
            return res.status(400).json({ error: "Captured payment amount is incomplete." });
        }

        const { data: order, error: lookupError } = await supabase
            .from("orders")
            .select("id,amount,payment_status,customer_email")
            .eq("razorpay_order_id", payment.order_id)
            .single();
        if (lookupError || !order) throw lookupError || new Error("Captured payment order was not found.");
        if (payment.amount !== order.amount * 100) {
            return res.status(400).json({ error: "Captured amount does not match the order." });
        }

        if (order.payment_status !== "paid") {
            const { error: updateError } = await supabase
                .from("orders")
                .update({ payment_status: "paid", razorpay_payment_id: payment.id })
                .eq("id", order.id);
            if (updateError) throw updateError;
        }
        await notifyOrderEmail(supabase, order, "payment-confirmation", "paid");
        return res.status(200).json({ received: true });
    } catch (error) {
        next(error);
    }
});

app.use(express.json({ limit: "32kb" }));

const appOrigin = process.env.APP_ORIGIN || process.env.RENDER_EXTERNAL_URL || `http://localhost:${port}`;
const configuredOrigin = new URL(appOrigin).origin;
app.use("/api", (req, res, next) => {
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
    const requestOrigin = req.get("origin");
    if (requestOrigin && requestOrigin !== configuredOrigin) {
        return res.status(403).json({ error: "This request did not come from the configured store." });
    }
    next();
});

const orderLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 12,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Too many checkout attempts. Please wait a minute and try again." }
});
const enquiryLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 8,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Too many submissions. Please try again later." }
});
const adminLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Too many admin requests. Please wait and try again." }
});

function getPublicConfig() {
    const required = ["SUPABASE_URL", "SUPABASE_ANON_KEY"];
    const missing = required.filter(key => !process.env[key]);
    if (missing.length) {
        const error = new Error("Supabase setup is incomplete. Configure the server environment.");
        error.status = 503;
        throw error;
    }
    let supabaseUrl;
    try {
        supabaseUrl = new URL(process.env.SUPABASE_URL);
    } catch {
        supabaseUrl = null;
    }
    if (!supabaseUrl || !["http:", "https:"].includes(supabaseUrl.protocol) || !supabaseUrl.hostname) {
        const error = new Error("SUPABASE_URL must be a valid HTTP or HTTPS URL, such as https://<project-ref>.supabase.co.");
        error.status = 503;
        throw error;
    }
    return {
        supabaseUrl: process.env.SUPABASE_URL,
        supabaseAnonKey: process.env.SUPABASE_ANON_KEY,
        razorpayKeyId: process.env.RAZORPAY_KEY_ID || null
    };
}

function getSupabaseAdmin() {
    const { supabaseUrl } = getPublicConfig();
    if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
        const error = new Error("Supabase service-role key is not configured on the server.");
        error.status = 503;
        throw error;
    }
    return createClient(supabaseUrl, process.env.SUPABASE_SERVICE_ROLE_KEY, {
        auth: { autoRefreshToken: false, persistSession: false }
    });
}

function getEmailTransporter() {
    if (emailTransporter) return emailTransporter;
    const required = ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "EMAIL_FROM"];
    if (required.some(key => !process.env[key])) return null;
    emailTransporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT),
        secure: process.env.SMTP_SECURE === "true",
        auth: {
            user: process.env.SMTP_USER,
            pass: process.env.SMTP_PASSWORD
        }
    });
    return emailTransporter;
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, character => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        "\"": "&quot;",
        "'": "&#39;"
    })[character]);
}

function createNewsletterUnsubscribeToken(email) {
    const secret = process.env.NEWSLETTER_TOKEN_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!secret) throw new Error("Newsletter token signing is not configured.");
    const encodedEmail = Buffer.from(email).toString("base64url");
    const signature = crypto.createHmac("sha256", secret).update(encodedEmail).digest("base64url");
    return `${encodedEmail}.${signature}`;
}

function getNewsletterUnsubscribeEmail(token) {
    if (typeof token !== "string" || token.length > 1024) return null;
    const [encodedEmail, suppliedSignature, extra] = token.split(".");
    if (!encodedEmail || !suppliedSignature || extra) return null;
    const secret = process.env.NEWSLETTER_TOKEN_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!secret) throw new Error("Newsletter token signing is not configured.");
    const expected = crypto.createHmac("sha256", secret).update(encodedEmail).digest();
    const supplied = Buffer.from(suppliedSignature, "base64url");
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;
    const email = Buffer.from(encodedEmail, "base64url").toString("utf8");
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

async function sendTransactionalEmail(to, subject, body) {
    const transporter = getEmailTransporter();
    if (!transporter) {
        console.warn("Email notification skipped: SMTP is not configured.");
        return false;
    }
    await transporter.sendMail({
        from: process.env.EMAIL_FROM,
        to,
        subject,
        text: body,
        html: `<div style="background:#050505;color:#eee;font-family:Arial,sans-serif;padding:32px"><h1 style="color:#e7d8b1;letter-spacing:5px">GLOOMS</h1><p style="line-height:1.7">${escapeHtml(body).replace(/\n/g, "<br>")}</p></div>`
    });
    return true;
}

async function notifyOrderEmail(supabase, order, type, statusLabel) {
    const recipient = order.customer_email;
    if (!recipient) return;
    const { data: notification, error: insertError } = await supabase
        .from("order_email_notifications")
        .insert({ order_id: order.id, event: type, status: "pending" })
        .select("id")
        .maybeSingle();
    if (insertError?.code === "23505") return;
    if (insertError) {
        console.error("Could not record an order email notification:", insertError);
        return;
    }
    if (!notification) return;

    try {
        const sent = await sendTransactionalEmail(
            recipient,
            `GLOOMS order ${statusLabel}`,
            `Your GLOOMS order ${order.id} is now ${statusLabel}. Order total: ₹${order.amount}.`
        );
        const { error } = await supabase.from("order_email_notifications")
            .update({ status: sent ? "sent" : "skipped" })
            .eq("id", notification.id);
        if (error) throw error;
    } catch (error) {
        const { error: updateError } = await supabase.from("order_email_notifications")
            .update({ status: "failed" })
            .eq("id", notification.id);
        if (updateError) console.error("Email notification status update failed:", updateError);
        console.error("Order email notification failed:", error);
    }
}

function getSupabasePublic() {
    const config = getPublicConfig();
    return createClient(config.supabaseUrl, config.supabaseAnonKey, {
        auth: { autoRefreshToken: false, persistSession: false }
    });
}

async function requireAuthenticatedCustomer(req, res, next) {
    const authorization = req.get("authorization") || "";
    if (!authorization.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Sign in to continue." });
    }

    try {
        const supabase = getSupabaseAdmin();
        const { data, error } = await supabase.auth.getUser(authorization.slice(7));
        if (error || !data.user) return res.status(401).json({ error: "Your login has expired. Sign in again." });
        req.customer = data.user;
        req.supabase = supabase;
        const config = getPublicConfig();
        req.userSupabase = createClient(config.supabaseUrl, config.supabaseAnonKey, {
            global: { headers: { Authorization: authorization } },
            auth: { autoRefreshToken: false, persistSession: false }
        });
        next();
    } catch (error) {
        next(error);
    }
}

function requireAdministrator(req, res, next) {
    if (req.customer?.app_metadata?.role !== "admin") {
        return res.status(403).json({ error: "Administrator access is required." });
    }
    next();
}

function validateProductInput(value, partial = false) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return "Enter valid product details.";
    const fields = ["id", "name", "description", "mini_price", "price", "mini_original_price", "original_price", "images", "fragrance_notes", "category", "stock_quantity", "is_available", "is_featured"];
    if (Object.keys(value).some(key => !fields.includes(key))) return "Product contains unsupported fields.";
    if (!partial || "id" in value) {
        if (typeof value.id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.id)) return "Product ID must use lowercase letters, numbers, and hyphens.";
    }
    if (!partial || "name" in value) {
        if (typeof value.name !== "string" || value.name.trim().length < 2 || value.name.trim().length > 100) return "Product name must be between 2 and 100 characters.";
    }
    for (const field of ["mini_price", "price"]) {
        if ((!partial || field in value) && (!Number.isInteger(value[field]) || value[field] < 0 || value[field] > 10000000)) return `Product ${field} must be a valid INR amount.`;
    }
    for (const [originalField, currentField, size] of [
        ["mini_original_price", "mini_price", "mini"],
        ["original_price", "price", "large"]
    ]) {
        if (originalField in value && value[originalField] !== null &&
            (!Number.isInteger(value[originalField]) ||
                value[originalField] < (Number.isInteger(value[currentField]) ? value[currentField] : 0) ||
                value[originalField] > 10000000)) {
            return `Original ${size} price must be greater than or equal to its current price.`;
        }
    }
    for (const field of ["description", "category"]) {
        if (field in value && (typeof value[field] !== "string" || value[field].length > (field === "description" ? 5000 : 100))) return `Product ${field} is invalid.`;
    }
    for (const field of ["images", "fragrance_notes"]) {
        if (field in value && (!Array.isArray(value[field]) || value[field].length > 12 ||
            value[field].some(item => typeof item !== "string" || item.length > 500))) return `Product ${field} must be an array of up to 12 strings.`;
    }
    if ("images" in value && value.images.some(image => !image.startsWith("./") && !/^https:\/\/[^/]+/.test(image))) return "Product images must use a local relative path or HTTPS URL.";
    if ("stock_quantity" in value && value.stock_quantity !== null &&
        (!Number.isInteger(value.stock_quantity) || value.stock_quantity < 0 || value.stock_quantity > 10000000)) return "Stock quantity must be a non-negative integer or null.";
    for (const field of ["is_available", "is_featured"]) {
        if (field in value && typeof value[field] !== "boolean") return `Product ${field} must be true or false.`;
    }
    return null;
}

function getRazorpay() {
    getPublicConfig();
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
        const error = new Error("Razorpay setup is incomplete. Configure the server environment.");
        error.status = 503;
        throw error;
    }
    return new Razorpay({
        key_id: process.env.RAZORPAY_KEY_ID,
        key_secret: process.env.RAZORPAY_KEY_SECRET
    });
}

function validateAddress(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return "Enter a valid delivery address.";
    }

    const requiredFields = {
        fullName: [2, 100],
        addressLine1: [5, 200],
        city: [2, 80],
        state: [2, 80],
        postalCode: [6, 6]
    };
    for (const [field, [minimum, maximum]] of Object.entries(requiredFields)) {
        if (typeof value[field] !== "string") return "Complete all required delivery address fields.";
        const normalized = value[field].trim();
        if (normalized.length < minimum || normalized.length > maximum) {
            return `${field} must be between ${minimum} and ${maximum} characters.`;
        }
    }

    if (!/^[1-9]\d{5}$/.test(value.postalCode.trim())) {
        return "Enter a valid 6-digit Indian PIN code.";
    }
    if (value.addressLine2 != null &&
        (typeof value.addressLine2 !== "string" || value.addressLine2.trim().length > 200)) {
        return "Address line 2 must be 200 characters or fewer.";
    }

    return null;
}

async function calculateOrder(supabase, items) {
    if (!Array.isArray(items) || items.length === 0 || items.length > 18) {
        return { error: "Your cart is empty or invalid." };
    }

    const quantities = new Map();
    for (const item of items) {
        if (!item || typeof item.productId !== "string" ||
            !["mini", "large", "combo"].includes(item.variant || "large") ||
            !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 20) {
            return { error: "One or more products in your cart are invalid." };
        }
        const key = `${item.productId}:${item.variant || "large"}`;
        quantities.set(key, (quantities.get(key) || 0) + item.quantity);
    }

    const productIds = [...new Set([...quantities.keys()].map(key => key.slice(0, key.lastIndexOf(":"))))];
    const { data: products, error } = await supabase
        .from("products")
        .select("id,name,mini_price,price,stock_quantity,is_available")
        .in("id", productIds);
    if (error) throw error;

    const productMap = new Map((products || []).map(product => [product.id, product]));
    const normalizedItems = [];
    const quantitiesByProduct = new Map();
    for (const [key, quantity] of quantities) {
        const separator = key.lastIndexOf(":");
        const productId = key.slice(0, separator);
        const variant = key.slice(separator + 1);
        const product = productMap.get(productId);
        if (!product || !product.is_available) return { error: "One or more products are unavailable." };
        if (quantity > 20) return { error: "A maximum of 20 units per fragrance and size may be ordered." };
        quantitiesByProduct.set(productId, (quantitiesByProduct.get(productId) || 0) + quantity);
        normalizedItems.push({
            product_id: product.id,
            name: product.name,
            variant,
            unit_price: variant === "mini" ? product.mini_price : product.price,
            quantity
        });
    }
    for (const [productId, quantity] of quantitiesByProduct) {
        const product = productMap.get(productId);
        if (product.stock_quantity !== null && quantity > product.stock_quantity) {
            return { error: `${product.name} does not have enough stock for this order.` };
        }
    }

    return {
        items: normalizedItems,
        amount: normalizedItems.reduce((sum, item) => sum + item.unit_price * item.quantity, 0)
    };
}

async function requireVerifiedCustomer(req, res, next) {
    const authorization = req.get("authorization") || "";
    if (!authorization.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Verify your mobile number to continue." });
    }

    try {
        const supabase = getSupabaseAdmin();
        const { data, error } = await supabase.auth.getUser(authorization.slice(7));
        if (error || !data.user) {
            return res.status(401).json({ error: "Your login has expired. Verify your mobile number again." });
        }
        if (!data.user.phone || !data.user.phone_confirmed_at) {
            return res.status(403).json({ error: "A verified mobile number is required to place an order." });
        }
        req.customer = data.user;
        req.supabase = supabase;
        next();
    } catch (error) {
        next(error);
    }
}

async function insertOrder(req, paymentMethod, paymentStatus, orderDetails) {
    const { data, error } = await req.supabase
        .from("orders")
        .insert({
            user_id: req.customer.id,
            customer_email: req.customer.email || "",
            customer_phone: req.customer.phone,
            shipping_address: orderDetails.address,
            items: orderDetails.items,
            amount: orderDetails.amount,
            payment_method: paymentMethod,
            payment_status: paymentStatus
        })
        .select("id")
        .single();
    if (error) throw error;
    return data;
}

async function reserveOrderStock(supabase, orderItems) {
    const quantities = new Map();
    for (const item of orderItems) quantities.set(item.product_id, (quantities.get(item.product_id) || 0) + item.quantity);
    const reserved = [];
    try {
        for (const [productId, quantity] of quantities) {
            const { data, error } = await supabase.rpc("reserve_product_stock", {
                p_product_id: productId,
                p_quantity: quantity
            });
            if (error) throw error;
            if (!data) {
                const error = new Error("One or more products no longer have enough stock.");
                error.status = 409;
                throw error;
            }
            reserved.push({ productId, quantity });
        }
        return reserved;
    } catch (error) {
        for (const item of reserved) {
            const { error: releaseError } = await supabase.rpc("release_product_stock", {
                p_product_id: item.productId,
                p_quantity: item.quantity
            });
            if (releaseError) throw releaseError;
        }
        throw error;
    }
}

async function releaseOrderStock(supabase, reserved) {
    for (const item of reserved) {
        const { error } = await supabase.rpc("release_product_stock", {
            p_product_id: item.productId,
            p_quantity: item.quantity
        });
        if (error) throw error;
    }
}

app.get("/api/config", (req, res, next) => {
    try {
        res.json(getPublicConfig());
    } catch (error) {
        next(error);
    }
});

app.get("/api/products", async (req, res, next) => {
    try {
        const supabase = getSupabasePublic();
        const columns = "id,name,description,mini_price,price,mini_original_price,original_price,images,fragrance_notes,category,is_available,is_featured,rating,review_count,created_at,updated_at";
        let query = supabase.from("products").select(columns).eq("is_available", true);
        const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100).replace(/[%_*]/g, "") : "";
        const category = typeof req.query.category === "string" ? req.query.category.trim().slice(0, 100) : "";
        if (search) query = query.or(`name.ilike.%${search}%,description.ilike.%${search}%,category.ilike.%${search}%`);
        if (category) query = query.eq("category", category);
        if (req.query.featured === "true") query = query.eq("is_featured", true);
        const sortFields = {
            price_asc: ["price", true],
            price_desc: ["price", false],
            newest: ["created_at", false],
            popularity: ["review_count", false],
            rating: ["rating", false],
            name: ["name", true]
        };
        const sort = sortFields[req.query.sort] || ["name", true];
        query = query.order(sort[0], { ascending: sort[1] });
        const { data, error } = await query;
        if (error) throw error;
        res.json({ products: data });
    } catch (error) {
        next(error);
    }
});

app.get("/api/products/:productId/reviews", async (req, res, next) => {
    try {
        const supabase = getSupabaseAdmin();
        const { data, error } = await supabase
            .from("reviews")
            .select("id,rating,review,created_at,user_id")
            .eq("product_id", req.params.productId)
            .eq("is_approved", true)
            .order("created_at", { ascending: false })
            .limit(50);
        if (error) throw error;
        res.json({ reviews: data });
    } catch (error) {
        next(error);
    }
});

app.post("/api/contact", enquiryLimiter, async (req, res, next) => {
    try {
        const { name, email, phone = "", subject, message } = req.body || {};
        if (typeof name !== "string" || name.trim().length < 2 || name.trim().length > 100 ||
            typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) || email.length > 254 ||
            typeof phone !== "string" || phone.trim().length > 20 ||
            typeof subject !== "string" || subject.trim().length < 2 || subject.trim().length > 150 ||
            typeof message !== "string" || message.trim().length < 10 || message.trim().length > 5000) {
            return res.status(400).json({ error: "Enter a valid name, email, subject, and message." });
        }
        const supabase = getSupabaseAdmin();
        const { error } = await supabase.from("contacts").insert({
            name: name.trim(),
            email: email.trim().toLowerCase(),
            phone: phone.trim(),
            subject: subject.trim(),
            message: message.trim()
        });
        if (error) throw error;
        res.status(201).json({ message: "Your message has been received." });
    } catch (error) {
        next(error);
    }
});

app.post("/api/newsletter", enquiryLimiter, async (req, res, next) => {
    try {
        const email = req.body?.email;
        if (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
            return res.status(400).json({ error: "Enter a valid email address." });
        }
        const supabase = getSupabaseAdmin();
        const normalizedEmail = email.trim().toLowerCase();
        const { data: existing, error: lookupError } = await supabase.from("newsletter_subscribers")
            .select("id,unsubscribed_at")
            .eq("email", normalizedEmail)
            .maybeSingle();
        if (lookupError) throw lookupError;
        const unsubscribeToken = createNewsletterUnsubscribeToken(normalizedEmail);
        let isNewSubscription = false;
        if (existing?.unsubscribed_at) {
            const { error } = await supabase.from("newsletter_subscribers")
                .update({ subscribed_at: new Date().toISOString(), unsubscribed_at: null })
                .eq("id", existing.id);
            if (error) throw error;
            isNewSubscription = true;
        } else if (!existing) {
            const { error } = await supabase.from("newsletter_subscribers").insert({ email: normalizedEmail });
            if (error?.code !== "23505" && error) throw error;
            isNewSubscription = !error;
        }
        if (isNewSubscription) {
            await sendTransactionalEmail(
                normalizedEmail,
                "Welcome to GLOOMS",
                `You are subscribed to GLOOMS updates.\n\nTo unsubscribe, use this link:\n${new URL(`/unsubscribe?token=${encodeURIComponent(unsubscribeToken)}`, appOrigin).toString()}`
            ).catch(error => console.error("Newsletter welcome email failed:", error));
        }
        res.status(201).json({
            message: existing && !existing.unsubscribed_at ? "This email is already subscribed." : "You are subscribed to GLOOMS updates.",
            unsubscribeToken
        });
    } catch (error) {
        next(error);
    }
});

app.post("/api/newsletter/unsubscribe", enquiryLimiter, async (req, res, next) => {
    try {
        const email = getNewsletterUnsubscribeEmail(req.body?.token);
        if (!email) return res.status(400).json({ error: "The unsubscribe link is invalid." });
        const supabase = getSupabaseAdmin();
        const { error } = await supabase.from("newsletter_subscribers")
            .update({ unsubscribed_at: new Date().toISOString() })
            .eq("email", email)
            .is("unsubscribed_at", null);
        if (error) throw error;
        res.json({ message: "You have been unsubscribed from GLOOMS updates." });
    } catch (error) {
        next(error);
    }
});

app.get("/api/profile", requireAuthenticatedCustomer, async (req, res, next) => {
    try {
        const { data, error } = await req.supabase
            .from("profiles")
            .select("full_name,phone,addresses,updated_at")
            .eq("user_id", req.customer.id)
            .maybeSingle();
        if (error) throw error;
        res.json({
            email: req.customer.email,
            full_name: data?.full_name || "",
            phone: req.customer.phone || data?.phone || "",
            addresses: data?.addresses || []
        });
    } catch (error) {
        next(error);
    }
});

app.patch("/api/profile", requireAuthenticatedCustomer, async (req, res, next) => {
    try {
        const { full_name: fullName, addresses } = req.body || {};
        if (typeof fullName !== "string" || fullName.trim().length < 2 || fullName.trim().length > 100 ||
            (addresses !== undefined && (!Array.isArray(addresses) || addresses.length > 10 ||
                addresses.some(address => validateAddress(address))))) {
            return res.status(400).json({ error: "Enter a valid name and up to 10 complete delivery addresses." });
        }
        const values = {
            user_id: req.customer.id,
            full_name: fullName.trim(),
            phone: req.customer.phone || "",
            updated_at: new Date().toISOString()
        };
        if (addresses !== undefined) values.addresses = addresses;
        const { data, error } = await req.supabase
            .from("profiles")
            .upsert(values, { onConflict: "user_id" })
            .select("full_name,phone,addresses,updated_at")
            .single();
        if (error) throw error;
        res.json(data);
    } catch (error) {
        next(error);
    }
});

app.get("/api/cart", requireAuthenticatedCustomer, async (req, res, next) => {
    try {
        const { data, error } = await req.supabase
            .from("carts")
            .select("product_id,variant,quantity,products(id,name,mini_price,price,images)")
            .eq("user_id", req.customer.id);
        if (error) throw error;
        res.json({ items: data });
    } catch (error) {
        next(error);
    }
});

app.put("/api/cart", requireAuthenticatedCustomer, async (req, res, next) => {
    try {
        const items = req.body?.items;
        if (!Array.isArray(items) || items.length > 18 || items.some(item =>
            !item || typeof item.product_id !== "string" || !["mini", "large", "combo"].includes(item.variant || "large") || !Number.isInteger(item.quantity) ||
            item.quantity < 1 || item.quantity > 20)) {
            return res.status(400).json({ error: "Cart must contain up to 18 product sizes with quantities from 1 to 20." });
        }
        const uniqueItems = new Map(items.map(item => [`${item.product_id}:${item.variant || "large"}`, {
            product_id: item.product_id,
            variant: item.variant || "large",
            quantity: item.quantity
        }]));
        if (uniqueItems.size !== items.length) return res.status(400).json({ error: "Each product may appear only once in the cart." });
        const { data: products, error: productError } = await req.supabase
            .from("products")
            .select("id,is_available,stock_quantity")
            .in("id", [...new Set([...uniqueItems.values()].map(item => item.product_id))]);
        if (productError) throw productError;
        const productMap = new Map((products || []).map(product => [product.id, product]));
        const quantitiesByProduct = new Map();
        for (const item of uniqueItems.values()) {
            const product = productMap.get(item.product_id);
            if (!product || !product.is_available) return res.status(400).json({ error: "Your cart contains an unavailable product." });
            quantitiesByProduct.set(item.product_id, (quantitiesByProduct.get(item.product_id) || 0) + item.quantity);
        }
        for (const [productId, quantity] of quantitiesByProduct) {
            const product = productMap.get(productId);
            if (product.stock_quantity !== null && quantity > product.stock_quantity) return res.status(400).json({ error: "Your cart contains more items than are in stock." });
        }
        const { error } = await req.userSupabase.rpc("replace_my_cart", {
            p_items: [...uniqueItems.values()]
        });
        if (error) throw error;
        res.json({ items: [...uniqueItems.values()] });
    } catch (error) {
        next(error);
    }
});

app.get("/api/orders", requireAuthenticatedCustomer, async (req, res, next) => {
    try {
        const { data, error } = await req.supabase
            .from("orders")
            .select("id,items,amount,currency,payment_method,payment_status,order_status,shipping_address,created_at")
            .eq("user_id", req.customer.id)
            .order("created_at", { ascending: false })
            .limit(100);
        if (error) throw error;
        res.json({ orders: data });
    } catch (error) {
        next(error);
    }
});

app.post("/api/reviews", requireAuthenticatedCustomer, async (req, res, next) => {
    try {
        const { product_id: productId, order_id: orderId, rating, review } = req.body || {};
        if (typeof productId !== "string" || typeof orderId !== "string" ||
            !Number.isInteger(rating) || rating < 1 || rating > 5 ||
            typeof review !== "string" || review.trim().length < 5 || review.trim().length > 2000) {
            return res.status(400).json({ error: "Enter a product, order, 1–5 star rating, and review of 5–2000 characters." });
        }
        const { data: order, error: orderError } = await req.supabase
            .from("orders")
            .select("items,order_status")
            .eq("id", orderId)
            .eq("user_id", req.customer.id)
            .single();
        if (orderError || !order) return res.status(404).json({ error: "The order could not be found." });
        const purchased = Array.isArray(order.items) && order.items.some(item => item.product_id === productId);
        if (!purchased || order.order_status !== "delivered") return res.status(403).json({ error: "Only customers who received this product can review it." });
        const { data, error } = await req.supabase.from("reviews").insert({
            product_id: productId,
            user_id: req.customer.id,
            order_id: orderId,
            rating,
            review: review.trim(),
            is_approved: false
        }).select("id,product_id,rating,review,created_at,is_approved").single();
        if (error?.code === "23505") return res.status(409).json({ error: "You have already reviewed this product for this order." });
        if (error) throw error;
        res.status(201).json({ review: data, message: "Your review was submitted for moderation." });
    } catch (error) {
        next(error);
    }
});

app.get("/api/admin/overview", adminLimiter, requireAuthenticatedCustomer, requireAdministrator, async (req, res, next) => {
    try {
        const { data, error } = await req.supabase.rpc("get_admin_overview");
        if (error) throw error;
        res.json(data);
    } catch (error) {
        next(error);
    }
});

app.get("/api/admin/customers", adminLimiter, requireAuthenticatedCustomer, requireAdministrator, async (req, res, next) => {
    try {
        const page = Math.max(1, Math.min(1000, Number.parseInt(req.query.page, 10) || 1));
        const { data, error } = await req.supabase.auth.admin.listUsers({ page, perPage: 50 });
        if (error) throw error;
        const search = typeof req.query.search === "string" ? req.query.search.trim().toLowerCase() : "";
        const users = data.users
            .filter(user => !search || user.email?.toLowerCase().includes(search) || user.phone?.includes(search))
            .map(user => ({
                id: user.id,
                email: user.email || "",
                phone: user.phone || "",
                created_at: user.created_at,
                role: user.app_metadata?.role === "admin" ? "admin" : "customer"
            }));
        res.json({ customers: users, page });
    } catch (error) {
        next(error);
    }
});

app.get("/api/admin/products", adminLimiter, requireAuthenticatedCustomer, requireAdministrator, async (req, res, next) => {
    try {
        const { data, error } = await req.supabase.from("products").select("*").order("name");
        if (error) throw error;
        res.json({ products: data });
    } catch (error) {
        next(error);
    }
});

app.post("/api/admin/products", adminLimiter, requireAuthenticatedCustomer, requireAdministrator, async (req, res, next) => {
    try {
        const validationError = validateProductInput(req.body);
        if (validationError) return res.status(400).json({ error: validationError });
        const product = {
            ...req.body,
            name: req.body.name.trim(),
            description: (req.body.description || "").trim(),
            category: (req.body.category || "").trim(),
            updated_at: new Date().toISOString()
        };
        const { data, error } = await req.supabase.from("products").insert(product).select("*").single();
        if (error?.code === "23505") return res.status(409).json({ error: "A product with this ID or name already exists." });
        if (error) throw error;
        res.status(201).json({ product: data });
    } catch (error) {
        next(error);
    }
});

app.patch("/api/admin/products/:productId", adminLimiter, requireAuthenticatedCustomer, requireAdministrator, async (req, res, next) => {
    try {
        if (req.body?.id !== undefined) return res.status(400).json({ error: "Product IDs cannot be changed." });
        const validationError = validateProductInput(req.body, true);
        if (validationError) return res.status(400).json({ error: validationError });
        const { data: current, error: lookupError } = await req.supabase.from("products")
            .select("id,mini_price,price,mini_original_price,original_price")
            .eq("id", req.params.productId)
            .maybeSingle();
        if (lookupError) throw lookupError;
        if (!current) return res.status(404).json({ error: "Product not found." });
        const proposedMiniOriginalPrice = req.body.mini_original_price !== undefined ? req.body.mini_original_price : current.mini_original_price;
        if (proposedMiniOriginalPrice != null && proposedMiniOriginalPrice < (req.body.mini_price ?? current.mini_price)) {
            return res.status(400).json({ error: "Original mini price must be greater than or equal to the current mini price." });
        }
        const proposedOriginalPrice = req.body.original_price !== undefined ? req.body.original_price : current.original_price;
        if (proposedOriginalPrice != null && proposedOriginalPrice < (req.body.price ?? current.price)) {
            return res.status(400).json({ error: "Original large price must be greater than or equal to the current large price." });
        }
        const updates = { ...req.body, updated_at: new Date().toISOString() };
        if (typeof updates.name === "string") updates.name = updates.name.trim();
        if (typeof updates.description === "string") updates.description = updates.description.trim();
        if (typeof updates.category === "string") updates.category = updates.category.trim();
        const { data, error } = await req.supabase.from("products")
            .update(updates)
            .eq("id", req.params.productId)
            .select("*")
            .single();
        if (error?.code === "23505") return res.status(409).json({ error: "A product with this name already exists." });
        if (error) throw error;
        res.json({ product: data });
    } catch (error) {
        next(error);
    }
});

app.post("/api/admin/cloudinary-signature", adminLimiter, requireAuthenticatedCustomer, requireAdministrator, (req, res) => {
    const required = ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"];
    if (required.some(key => !process.env[key])) {
        return res.status(503).json({ error: "Cloudinary image uploads are not configured on the server." });
    }
    const timestamp = Math.floor(Date.now() / 1000);
    const folder = "glooms/products";
    const signature = crypto.createHmac("sha1", process.env.CLOUDINARY_API_SECRET)
        .update(`folder=${folder}&timestamp=${timestamp}`)
        .digest("hex");
    res.json({
        cloudName: process.env.CLOUDINARY_CLOUD_NAME,
        apiKey: process.env.CLOUDINARY_API_KEY,
        timestamp,
        folder,
        signature
    });
});

app.delete("/api/admin/products/:productId", adminLimiter, requireAuthenticatedCustomer, requireAdministrator, async (req, res, next) => {
    try {
        const { data, error } = await req.supabase.from("products")
            .delete()
            .eq("id", req.params.productId)
            .select("id")
            .maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ error: "Product not found." });
        res.json({ deleted: data.id });
    } catch (error) {
        next(error);
    }
});

app.get("/api/admin/orders", adminLimiter, requireAuthenticatedCustomer, requireAdministrator, async (req, res, next) => {
    try {
        let query = req.supabase.from("orders")
            .select("id,user_id,customer_phone,shipping_address,items,amount,currency,payment_method,payment_status,order_status,created_at")
            .order("created_at", { ascending: false })
            .limit(100);
        if (typeof req.query.status === "string" &&
            ["pending", "confirmed", "processing", "shipped", "delivered", "cancelled"].includes(req.query.status)) {
            query = query.eq("order_status", req.query.status);
        }
        if (typeof req.query.search === "string" && req.query.search.trim()) {
            const search = req.query.search.trim().slice(0, 100);
            if (/^[0-9a-f-]{36}$/i.test(search)) query = query.eq("id", search);
            else query = query.ilike("customer_phone", `%${search.replace(/[%_*]/g, "")}%`);
        }
        const { data, error } = await query;
        if (error) throw error;
        res.json({ orders: data });
    } catch (error) {
        next(error);
    }
});

app.patch("/api/admin/orders/:orderId/status", adminLimiter, requireAuthenticatedCustomer, requireAdministrator, async (req, res, next) => {
    try {
        const statuses = ["pending", "confirmed", "processing", "shipped", "delivered", "cancelled"];
        if (!statuses.includes(req.body?.status)) return res.status(400).json({ error: "Choose a valid order status." });
        if (req.body.status === "cancelled") {
            const { data, error } = await req.supabase.rpc("cancel_order_and_release_stock", {
                p_order_id: req.params.orderId
            });
            if (error?.message?.includes("Paid orders")) return res.status(409).json({ error: error.message });
            if (error) throw error;
            if (!data) return res.status(404).json({ error: "Order not found." });
            await notifyOrderEmail(req.supabase, data, "order-cancelled", "cancelled");
            return res.json({ order: data });
        }
        const { data, error } = await req.supabase.from("orders")
            .update({ order_status: req.body.status })
            .eq("id", req.params.orderId)
            .select("id,customer_email,amount,order_status,payment_status")
            .maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ error: "Order not found." });
        if (req.body.status === "shipped") await notifyOrderEmail(req.supabase, data, "order-shipped", "shipped");
        if (req.body.status === "delivered") await notifyOrderEmail(req.supabase, data, "order-delivered", "delivered");
        res.json({ order: data });
    } catch (error) {
        next(error);
    }
});

app.get("/api/admin/reviews", adminLimiter, requireAuthenticatedCustomer, requireAdministrator, async (req, res, next) => {
    try {
        const { data, error } = await req.supabase.from("reviews")
            .select("id,product_id,user_id,order_id,rating,review,is_approved,created_at")
            .order("created_at", { ascending: false })
            .limit(100);
        if (error) throw error;
        res.json({ reviews: data });
    } catch (error) {
        next(error);
    }
});

app.patch("/api/admin/reviews/:reviewId", adminLimiter, requireAuthenticatedCustomer, requireAdministrator, async (req, res, next) => {
    try {
        if (typeof req.body?.is_approved !== "boolean") return res.status(400).json({ error: "Set is_approved to true or false." });
        const { data, error } = await req.supabase.from("reviews")
            .update({ is_approved: req.body.is_approved })
            .eq("id", req.params.reviewId)
            .select("id,is_approved")
            .maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ error: "Review not found." });
        res.json({ review: data });
    } catch (error) {
        next(error);
    }
});

app.get("/api/admin/contacts", adminLimiter, requireAuthenticatedCustomer, requireAdministrator, async (req, res, next) => {
    try {
        const { data, error } = await req.supabase.from("contacts").select("*").order("created_at", { ascending: false }).limit(100);
        if (error) throw error;
        res.json({ contacts: data });
    } catch (error) {
        next(error);
    }
});

app.get("/api/admin/newsletter", adminLimiter, requireAuthenticatedCustomer, requireAdministrator, async (req, res, next) => {
    try {
        const { data, error } = await req.supabase.from("newsletter_subscribers")
            .select("id,email,subscribed_at,unsubscribed_at")
            .order("subscribed_at", { ascending: false })
            .limit(500);
        if (error) throw error;
        res.json({ subscribers: data });
    } catch (error) {
        next(error);
    }
});

app.get("/admin", (req, res) => {
    res.sendFile(path.join(appDirectory, "admin.html"));
});

app.get("/unsubscribe", (req, res) => {
    res.sendFile(path.join(appDirectory, "glooms_scents_beyond_the_living.html"));
});

app.post("/api/orders/create", orderLimiter, requireVerifiedCustomer, async (req, res, next) => {
    try {
        const addressError = validateAddress(req.body.shippingAddress);
        if (addressError) return res.status(400).json({ error: addressError });

        const orderDetails = await calculateOrder(req.supabase, req.body.items);
        if (orderDetails.error) return res.status(400).json({ error: orderDetails.error });
        orderDetails.address = {
            fullName: req.body.shippingAddress.fullName.trim(),
            addressLine1: req.body.shippingAddress.addressLine1.trim(),
            addressLine2: (req.body.shippingAddress.addressLine2 || "").trim(),
            city: req.body.shippingAddress.city.trim(),
            state: req.body.shippingAddress.state.trim(),
            postalCode: req.body.shippingAddress.postalCode.trim(),
            country: "India"
        };

        const razorpay = req.body.paymentMethod === "razorpay" ? getRazorpay() : null;
        if (req.body.paymentMethod !== "cod" && req.body.paymentMethod !== "razorpay") {
            return res.status(400).json({ error: "Choose a supported payment method." });
        }

        const reservedStock = await reserveOrderStock(req.supabase, orderDetails.items);
        if (req.body.paymentMethod === "cod") {
            try {
                const order = await insertOrder(req, "cod", "cod_pending", orderDetails);
                await notifyOrderEmail(req.supabase, {
                    id: order.id,
                    customer_email: req.customer.email,
                    amount: orderDetails.amount
                }, "order-confirmation", "confirmed");
                return res.status(201).json({ orderId: order.id, paymentMethod: "cod" });
            } catch (error) {
                await releaseOrderStock(req.supabase, reservedStock);
                throw error;
            }
        }

        let order;
        try {
            order = await insertOrder(req, "razorpay", "created", orderDetails);
            const razorpayOrder = await razorpay.orders.create({
                amount: orderDetails.amount * 100,
                currency: "INR",
                receipt: order.id,
                notes: { glooms_order_id: order.id, customer_id: req.customer.id }
            });
            const { error } = await req.supabase
                .from("orders")
                .update({ razorpay_order_id: razorpayOrder.id })
                .eq("id", order.id);
            if (error) throw error;
            return res.status(201).json({
                orderId: order.id,
                razorpayOrderId: razorpayOrder.id,
                amount: razorpayOrder.amount,
                currency: razorpayOrder.currency
            });
        } catch (error) {
            if (order) {
                const { error: updateError } = await req.supabase.from("orders")
                    .update({ payment_status: "failed", order_status: "cancelled" })
                    .eq("id", order.id);
                if (updateError) throw updateError;
            }
            await releaseOrderStock(req.supabase, reservedStock);
            throw error;
        }
    } catch (error) {
        next(error);
    }
});

app.post("/api/orders/verify-payment", orderLimiter, requireVerifiedCustomer, async (req, res, next) => {
    try {
        const { razorpay_order_id: razorpayOrderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body;
        if ([razorpayOrderId, paymentId, signature].some(value => typeof value !== "string" || value.length > 200)) {
            return res.status(400).json({ error: "Payment verification details are incomplete." });
        }

        const { data: order, error: orderError } = await req.supabase
            .from("orders")
            .select("id,user_id,customer_email,amount,payment_status,razorpay_order_id")
            .eq("razorpay_order_id", razorpayOrderId)
            .eq("user_id", req.customer.id)
            .single();
        if (orderError || !order) return res.status(404).json({ error: "The matching order could not be found." });

        const expectedSignature = crypto
            .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET || "")
            .update(`${razorpayOrderId}|${paymentId}`)
            .digest();
        let suppliedSignature;
        try {
            suppliedSignature = Buffer.from(signature, "hex");
        } catch {
            return res.status(400).json({ error: "The payment signature is invalid." });
        }
        if (suppliedSignature.length !== expectedSignature.length ||
            !crypto.timingSafeEqual(expectedSignature, suppliedSignature)) {
            return res.status(400).json({ error: "Payment signature verification failed." });
        }

        if (order.payment_status !== "paid") {
            const razorpay = getRazorpay();
            let payment = await razorpay.payments.fetch(paymentId);
            if (payment.order_id !== razorpayOrderId || payment.amount !== order.amount * 100) {
                return res.status(400).json({ error: "Payment does not match this order." });
            }
            if (payment.status === "authorized") {
                payment = await razorpay.payments.capture(paymentId, payment.amount, payment.currency);
            }
            if (payment.status !== "captured") {
                return res.status(402).json({ error: "Payment has not been captured. Please try again or choose another method." });
            }
            const { error: updateError } = await req.supabase
                .from("orders")
                .update({
                    payment_status: "paid",
                    razorpay_payment_id: paymentId
                })
                .eq("id", order.id)
                .eq("user_id", req.customer.id);
            if (updateError) throw updateError;
        }

        await notifyOrderEmail(req.supabase, order, "payment-confirmation", "paid");
        return res.json({ orderId: order.id, paymentStatus: "paid" });
    } catch (error) {
        next(error);
    }
});

app.use("/api", (req, res) => {
    res.status(404).json({ error: "API endpoint not found." });
});

app.use((req, res, next) => {
    const requestedPath = path.resolve(appDirectory, `.${decodeURIComponent(req.path)}`);
    const privatePaths = [
        path.resolve(appDirectory, "server.js"),
        path.resolve(appDirectory, "package.json"),
        path.resolve(appDirectory, ".env.example"),
        path.resolve(appDirectory, "supabase")
    ];
    if (privatePaths.some(privatePath =>
        requestedPath === privatePath || requestedPath.startsWith(privatePath + path.sep))) {
        return res.sendStatus(404);
    }
    next();
});

app.use(express.static(appDirectory, {
    dotfiles: "deny",
    index: "glooms_scents_beyond_the_living.html"
}));

app.use((error, req, res, next) => {
    console.error("Request failed:", error);
    if (res.headersSent) return next(error);
    const status = Number.isInteger(error.status) ? error.status : 500;
    const message = status >= 500 && status !== 503
        ? "The request could not be completed. Please try again."
        : error.message;
    res.status(status).json({ error: message });
});

app.listen(port, () => {
    console.log(`GLOOMS store is running at http://localhost:${port}`);
});
