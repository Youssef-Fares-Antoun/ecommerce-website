require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcrypt');
const path = require('path');
const { Sequelize, DataTypes, Op } = require('sequelize');
const pg = require('pg');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const multer = require('multer');
const nodemailer = require('nodemailer');
const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');

const app = express();
const PORT = process.env.PORT || 3000;

const getJwtSecret = () => {
  const secret = process.env.JWT_SECRET;
  if (!secret || typeof secret !== 'string' || !secret.trim()) {
    throw new Error('Server configuration error: JWT_SECRET is not set.');
  }
  return secret;
};

if (!process.env.JWT_SECRET) {
  console.warn('⚠️ SECURITY WARNING: JWT_SECRET is missing from environment variables.');
}
if (!process.env.DATABASE_URL) {
  console.warn('⚠️ CONFIG WARNING: DATABASE_URL is missing from environment variables.');
}

const PROTECTED_OWNER_EMAIL = (process.env.ADMIN_OWNER_EMAIL || '').trim().toLowerCase();
const isProtectedOwner = (user) => {
  if (!user) return false;
  const email = String(user.email || '').trim().toLowerCase();
  return Number(user.id) === 1 || (Boolean(PROTECTED_OWNER_EMAIL) && email === PROTECTED_OWNER_EMAIL);
};

// Precomputed dummy hash for constant-time failed logins
const DUMMY_BCRYPT_HASH = '$2b$10$CwTycUXWue0Thq9StjUM0uJ8uX8l7V.zY9U7pD9P4v7q6vJ/G9L5O';

const ALLOWED_ORIGINS = new Set(
  [
    'https://revvocartshirts.vercel.app',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:5500',
    'http://127.0.0.1:5500',
    `http://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`,
    process.env.APP_URL,
    ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : [])
  ]
    .map(origin => (origin ? String(origin).trim().replace(/\/+$/, '') : ''))
    .filter(Boolean)
);

const getSafeOrigin = (req) => {
  const reqOrigin = req.headers.origin ? String(req.headers.origin).trim().replace(/\/+$/, '') : '';
  if (reqOrigin && ALLOWED_ORIGINS.has(reqOrigin)) {
    return reqOrigin;
  }
  if (process.env.APP_URL) {
    return String(process.env.APP_URL).trim().replace(/\/+$/, '');
  }
  return process.env.NODE_ENV === 'production'
    ? 'https://revvocartshirts.vercel.app'
    : `http://localhost:${PORT}`;
};

const AUTH_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax',
  path: '/',
  maxAge: 24 * 60 * 60 * 1000
};

const CLEAR_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax',
  path: '/'
};

const GUEST_REVIEW_COOKIE_NAME = 'revvo_guest_reviews';
const GUEST_REVIEW_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax',
  path: '/',
  maxAge: 30 * 24 * 60 * 60 * 1000
};

const SAFE_USER_EXCLUDE = ['password', 'resetCode', 'resetCodeExpires'];
const sanitizeUser = (user, { includeAdminFields = false } = {}) => {
  if (!user) return null;
  const plain = typeof user.get === 'function' ? user.get({ plain: true }) : user;
  const result = {
    id: plain.id,
    name: plain.name,
    email: plain.email,
    phone: plain.phone || null,
    isAdmin: Boolean(plain.isAdmin),
    isBanned: Boolean(plain.isBanned),
    createdAt: plain.createdAt || null
  };
  if (includeAdminFields) {
    result.lastIp = plain.lastIp || null;
    result.isProtectedOwner = isProtectedOwner(plain);
  }
  return result;
};

const parsePositiveInt = (val) => {
  if (typeof val === 'number') {
    return Number.isInteger(val) && val > 0 ? val : null;
  }
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
};

const STRICT_EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}$/;

const isValidEmail = (val) => {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (trimmed.length < 5 || trimmed.length > 254) return false;
  if (trimmed.includes('..')) return false;
  return STRICT_EMAIL_REGEX.test(trimmed);
};

const validateAuthEmailFormat = (req, res, next) => {
  const email = req.body ? req.body.email : undefined;
  if (!isValidEmail(email)) {
    return res.status(400).json({
      message: 'Please enter a valid email address',
      error: 'Please enter a valid email address'
    });
  }
  return next();
};

const escapeHtml = (str) => {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
};

const sanitizeStringValue = (val) => {
  return val
    .replace(/\0/g, '')
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<\/?(?:iframe|object|embed|svg|math|form|base)\b[^>]*>/gi, '')
    .replace(/javascript\s*:/gi, '');
};

const RAW_PASSWORD_KEYS = new Set(['password', 'newPassword', 'currentPassword', 'confirmPassword']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const sanitizeRecursive = (value, keyName = '', depth = 0) => {
  if (depth > 12 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (RAW_PASSWORD_KEYS.has(keyName)) {
      return value.replace(/\0/g, '');
    }
    return sanitizeStringValue(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeRecursive(item, keyName, depth + 1));
  }
  if (typeof value === 'object') {
    const cleanObj = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key) || key.startsWith('$')) {
        continue;
      }
      cleanObj[key] = sanitizeRecursive(value[key], key, depth + 1);
    }
    return cleanObj;
  }
  return value;
};

const sanitizeRequestInputs = (req, res, next) => {
  if (req.body && typeof req.body === 'object') {
    req.body = sanitizeRecursive(req.body);
  }
  if (req.query && typeof req.query === 'object') {
    req.query = sanitizeRecursive(req.query);
  }
  if (req.params && typeof req.params === 'object') {
    req.params = sanitizeRecursive(req.params);
  }
  next();
};

// 🚀 EMAIL TRANSPORTER SETUP
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS
  }
});

// --- ZONE 1: SECURITY & CORE MIDDLEWARE ---
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(helmet({
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
      imgSrc: ["'self'", "data:", "blob:", "https://res.cloudinary.com", "https:"],
      connectSrc: ["'self'", "https://revvocartshirts.vercel.app"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'", "https://checkout.stripe.com"]
    }
  }
}));

app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    const cleanOrigin = String(origin).trim().replace(/\/+$/, '');
    if (ALLOWED_ORIGINS.has(cleanOrigin)) return callback(null, true);
    const err = new Error('Not allowed by CORS');
    err.status = 403;
    return callback(err);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use(cookieParser());
app.use(sanitizeRequestInputs);

const createLimiter = ({ windowMs, max, message }) => rateLimit({
  windowMs,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(429).json({ message, error: message });
  }
});

const authLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: 'Too many authentication attempts. Please wait 15 minutes and try again.'
});

const sensitiveWriteLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 25,
  message: 'Too many requests. Please wait a few minutes and try again.'
});

const apiGeneralLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 300,
  message: 'Rate limit exceeded. Please try again shortly.'
});

app.use('/api/', apiGeneralLimiter);

app.get(['/admin', '/admin/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'docs', 'admin', 'admin.html'));
});

app.use(express.static(path.join(__dirname, 'docs')));
app.use('/admin', express.static(path.join(__dirname, 'docs', 'admin')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'docs', 'index.html'));
});

// 🚀 ZONE 2: CLOUDINARY MEDIA STORAGE
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: { 
      folder: 'cartees-showroom', 
      allowed_formats: ['jpg', 'png', 'jpeg', 'webp'] 
  }
});
const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const upload = multer({
  storage: storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_IMAGE_MIME_TYPES.has(file.mimetype)) {
      return cb(null, true);
    }
    const err = new Error('Invalid image file type. Only JPEG, PNG, WEBP, and GIF are allowed.');
    err.status = 400;
    return cb(err);
  }
});

// 🚀 ZONE 3: NEON CLOUD DATABASE CONNECTION
const sequelize = new Sequelize(process.env.DATABASE_URL, {
  dialect: 'postgres',
  dialectModule: pg,
  schema: 'public',
  define: {
    schema: 'public'
  },
  dialectOptions: {
    ssl: {
      require: true,
      rejectUnauthorized: false
    }
  },
  logging: false
});

// --- ZONE 4: DATA MODEL ---
const Product = sequelize.define('Product', {
  name: { type: DataTypes.STRING, allowNull: false }, 
  price: { type: DataTypes.FLOAT, allowNull: false },
  image: { type: DataTypes.STRING },
  category: { type: DataTypes.STRING },
  isFeatured: { type: DataTypes.BOOLEAN, defaultValue: false }, 
  isBestSeller: { type: DataTypes.BOOLEAN, defaultValue: false }
});

const Brand = sequelize.define('Brand', {
  name: { type: DataTypes.STRING, allowNull: false },
  logo: { type: DataTypes.STRING, allowNull: false },
  filterValue: { type: DataTypes.STRING, allowNull: false }
});

const User = sequelize.define('User', {
  name: { type: DataTypes.STRING, allowNull: false },
  email: { type: DataTypes.STRING, allowNull: false, unique: true },
  password: { type: DataTypes.STRING, allowNull: false },
  address: { type: DataTypes.STRING, allowNull: true  },
  phone: { type: DataTypes.STRING, allowNull: true },
  isAdmin: { type: DataTypes.BOOLEAN, defaultValue: false },
  isBanned: { type: DataTypes.BOOLEAN, defaultValue: false }, // 🚀 Added ban tracking
  lastIp: { type: DataTypes.STRING, allowNull: true }, // 🚀 Track user IP for IP-level bans
  resetCode: { type: DataTypes.STRING, allowNull: true },
  resetCodeExpires: { type: DataTypes.DATE, allowNull: true }
});

const BannedIdentity = sequelize.define('BannedIdentity', {
  email: { type: DataTypes.STRING, allowNull: true },
  ipAddress: { type: DataTypes.STRING, allowNull: true },
  userId: { type: DataTypes.INTEGER, allowNull: true },
  reason: { type: DataTypes.STRING, allowNull: true }
});

const Address = sequelize.define('Address', {
  firstName: { type: DataTypes.STRING, allowNull: false },
  lastName: { type: DataTypes.STRING, allowNull: false },
  phone: { type: DataTypes.STRING, allowNull: false },
  street: { type: DataTypes.STRING, allowNull: false },
  city: { type: DataTypes.STRING, allowNull: false },
  governorate: { type: DataTypes.STRING, allowNull: false },
  isDefault: { type: DataTypes.BOOLEAN, defaultValue: false }
});

User.hasMany(Address);
Address.belongsTo(User);

const SiteReview = sequelize.define('SiteReview', {
  reviewerName: { type: DataTypes.STRING, allowNull: false },
  rating: { type: DataTypes.INTEGER, allowNull: false }, 
  comment: { type: DataTypes.TEXT, allowNull: false }
});

User.hasMany(SiteReview);
SiteReview.belongsTo(User);

const ProductReview = sequelize.define('ProductReview', {
  reviewerName: { type: DataTypes.STRING, allowNull: false },
  rating: { type: DataTypes.INTEGER, allowNull: false }, 
  comment: { type: DataTypes.TEXT, allowNull: false }
});

Product.hasMany(ProductReview);
ProductReview.belongsTo(Product);
User.hasMany(ProductReview);
ProductReview.belongsTo(User);

const Order = sequelize.define('Order', {
  totalAmount: { type: DataTypes.FLOAT, allowNull: false },
  status: { type: DataTypes.STRING, defaultValue: 'Processing' },
  paymentMethod: { type: DataTypes.STRING, defaultValue: 'card' },
  customerName: { type: DataTypes.STRING, allowNull: true },
  customerEmail: { type: DataTypes.STRING, allowNull: true },
  customerPhone: { type: DataTypes.STRING, allowNull: true },
  shippingAddress: { type: DataTypes.TEXT, allowNull: true }
});

const OrderItem = sequelize.define('OrderItem', {
  name: { type: DataTypes.STRING, allowNull: false },
  size: { type: DataTypes.STRING, allowNull: false },
  price: { type: DataTypes.FLOAT, allowNull: false },
  quantity: { type: DataTypes.INTEGER, allowNull: false }
});

User.hasMany(Order);
Order.belongsTo(User);
Order.hasMany(OrderItem);
OrderItem.belongsTo(Order);

const PromoCode = sequelize.define('PromoCode', {
  code: { type: DataTypes.STRING, allowNull: false, unique: true },
  discountPercent: { type: DataTypes.FLOAT, allowNull: false, defaultValue: 10 },
  isActive: { type: DataTypes.BOOLEAN, defaultValue: true }
});

async function ensureReviewColumns() {
  try {
    await sequelize.query('ALTER TABLE "SiteReviews" ADD COLUMN IF NOT EXISTS "UserId" INTEGER REFERENCES "Users"(id) ON DELETE SET NULL;');
    await sequelize.query('ALTER TABLE "ProductReviews" ADD COLUMN IF NOT EXISTS "UserId" INTEGER REFERENCES "Users"(id) ON DELETE SET NULL;');
    await sequelize.query('ALTER TABLE "Users" ADD COLUMN IF NOT EXISTS "isBanned" BOOLEAN DEFAULT false;');
    await sequelize.query('ALTER TABLE "Users" ADD COLUMN IF NOT EXISTS "lastIp" VARCHAR(255);');
    await sequelize.query('ALTER TABLE "Users" ADD COLUMN IF NOT EXISTS "resetCode" VARCHAR(255);');
    await sequelize.query('ALTER TABLE "Users" ADD COLUMN IF NOT EXISTS "resetCodeExpires" TIMESTAMPTZ;');
    await sequelize.query('ALTER TABLE "Orders" ADD COLUMN IF NOT EXISTS "customerName" VARCHAR(255);');
    await sequelize.query('ALTER TABLE "Orders" ADD COLUMN IF NOT EXISTS "customerEmail" VARCHAR(255);');
    await sequelize.query('ALTER TABLE "Orders" ADD COLUMN IF NOT EXISTS "customerPhone" VARCHAR(255);');
    await sequelize.query('ALTER TABLE "Orders" ADD COLUMN IF NOT EXISTS "shippingAddress" TEXT;');
    await sequelize.query('ALTER TABLE "Orders" ALTER COLUMN "UserId" DROP NOT NULL;').catch(() => {});
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS "BannedIdentities" (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255),
        "ipAddress" VARCHAR(255),
        "userId" INTEGER,
        reason VARCHAR(255),
        "createdAt" TIMESTAMPTZ DEFAULT NOW(),
        "updatedAt" TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    if (PROTECTED_OWNER_EMAIL) {
      await sequelize.query(
        'UPDATE "Users" SET "isAdmin" = true, "isBanned" = false WHERE id = 1 OR LOWER(email) = :ownerEmail;',
        { replacements: { ownerEmail: PROTECTED_OWNER_EMAIL } }
      );
      await sequelize.query(
        'DELETE FROM "BannedIdentities" WHERE "userId" = 1 OR LOWER(email) = :ownerEmail;',
        { replacements: { ownerEmail: PROTECTED_OWNER_EMAIL } }
      );
    } else {
      await sequelize.query('UPDATE "Users" SET "isAdmin" = true, "isBanned" = false WHERE id = 1;');
      await sequelize.query('DELETE FROM "BannedIdentities" WHERE "userId" = 1;');
    }
  } catch (e) {
    // Ignore if table doesn't exist yet or dialect doesn't support IF NOT EXISTS
  }
}

async function initDb() {
  try {
    await sequelize.sync({ alter: true }); 
    console.log("✅ Database Synced (Persistence Mode On)");
  } catch (error) {
    console.error("❌ DB Error:", error);
  }
}

ensureReviewColumns();
if (process.env.NODE_ENV !== 'production') {
    initDb();
}

// --- ZONE 5: AUTH & API HELPERS ---
const verifyTokenSafe = (token) => {
  if (!token || typeof token !== 'string') return null;
  try {
    return jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
  } catch (err) {
    return null;
  }
};

const getClientIp = (req) => {
  const raw = req.ip || (req.socket && req.socket.remoteAddress) || null;
  return raw ? String(raw).replace(/^::ffff:/, '').trim() : null;
};

const getOwnedGuestReviews = (req) => {
  const empty = { site: [], product: [] };
  const rawCookie = req.cookies ? req.cookies[GUEST_REVIEW_COOKIE_NAME] : null;
  const decoded = verifyTokenSafe(rawCookie);
  if (!decoded || decoded.purpose !== 'guest_review_ownership') return empty;
  return {
    site: Array.isArray(decoded.site) ? decoded.site.map(Number).filter(Number.isInteger) : [],
    product: Array.isArray(decoded.product) ? decoded.product.map(Number).filter(Number.isInteger) : []
  };
};

const setOwnedGuestReview = (req, res, reviewType, reviewId) => {
  const numericId = Number(reviewId);
  if (!Number.isInteger(numericId) || numericId <= 0) return;
  const current = getOwnedGuestReviews(req);
  const key = reviewType === 'product' ? 'product' : 'site';
  const nextList = current[key].includes(numericId)
    ? current[key]
    : [...current[key], numericId].slice(-50);
  const payload = {
    purpose: 'guest_review_ownership',
    site: key === 'site' ? nextList : current.site.slice(-50),
    product: key === 'product' ? nextList : current.product.slice(-50)
  };
  const signed = jwt.sign(payload, getJwtSecret(), { expiresIn: '30d', algorithm: 'HS256' });
  res.cookie(GUEST_REVIEW_COOKIE_NAME, signed, GUEST_REVIEW_COOKIE_OPTIONS);
};

const requireAuth = async (req, res, next) => {
  const token = req.cookies ? req.cookies.token : null;
  if (!token) {
    return res.status(401).json({ message: 'Authentication required', error: 'Authentication required' });
  }
  const verified = verifyTokenSafe(token);
  if (!verified || !verified.id) {
    res.clearCookie('token', CLEAR_COOKIE_OPTIONS);
    return res.status(401).json({ message: 'Invalid or expired session', error: 'Invalid or expired session' });
  }
  try {
    const user = await User.findByPk(verified.id, { attributes: { exclude: SAFE_USER_EXCLUDE } });
    if (!user) {
      res.clearCookie('token', CLEAR_COOKIE_OPTIONS);
      return res.status(401).json({ message: 'Invalid or expired session', error: 'Invalid or expired session' });
    }
    if (user.isBanned && !isProtectedOwner(user)) {
      res.clearCookie('token', CLEAR_COOKIE_OPTIONS);
      return res.status(403).json({
        message: 'Access Denied: Your account has been banned.',
        error: 'Access Denied: Your account has been banned.',
        isBanned: true
      });
    }
    req.user = user;
    return next();
  } catch (err) {
    return res.status(500).json({ message: 'Authentication check failed', error: 'Authentication check failed' });
  }
};

const requireAdmin = (req, res, next) => {
  return requireAuth(req, res, () => {
    if (!req.user || !req.user.isAdmin) {
      return res.status(403).json({ message: 'Access Denied: Admins Only!', error: 'Access Denied: Admins Only!' });
    }
    return next();
  });
};

const getOptionalAuthUser = async (req) => {
  const token = req.cookies ? req.cookies.token : null;
  const verified = verifyTokenSafe(token);
  if (!verified || !verified.id) return null;
  try {
    const user = await User.findByPk(verified.id, { attributes: { exclude: SAFE_USER_EXCLUDE } });
    if (!user) return null;
    if (user.isBanned && !isProtectedOwner(user)) return null;
    return user;
  } catch (err) {
    return null;
  }
};

const isSafeImagePath = (val) => {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 500) return false;
  if (trimmed.startsWith('https://')) return true;
  if (/^\/?(?:images\/)?[a-zA-Z0-9_.\-\/]+\.(?:jpg|jpeg|png|webp|gif)$/i.test(trimmed)) return true;
  return false;
};

const extractProductPayload = (body, file, isUpdate = false) => {
  const payload = {};
  if (!isUpdate || body.name !== undefined) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 160) {
      return { error: 'Product name must be between 1 and 160 characters.' };
    }
    payload.name = name;
  }
  if (!isUpdate || body.price !== undefined) {
    const parsedPrice = Number(body.price);
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0 || parsedPrice > 1000000) {
      return { error: 'Product price must be a valid positive number.' };
    }
    payload.price = parsedPrice;
  }
  if (body.category !== undefined) {
    const category = typeof body.category === 'string' ? body.category.trim().toLowerCase() : '';
    if (category.length > 80) {
      return { error: 'Category must be 80 characters or fewer.' };
    }
    payload.category = category;
  }
  if (!isUpdate || body.isFeatured !== undefined) {
    payload.isFeatured = body.isFeatured === true || body.isFeatured === 'true';
  }
  if (!isUpdate || body.isBestSeller !== undefined) {
    payload.isBestSeller = body.isBestSeller === true || body.isBestSeller === 'true';
  }
  if (file) {
    payload.image = file.path;
  } else if (body.image !== undefined && String(body.image).trim() !== '') {
    if (!isSafeImagePath(body.image)) {
      return { error: 'Invalid product image path or URL.' };
    }
    payload.image = body.image.trim();
  }
  return { payload };
};

app.get('/api/products', async (req, res) => {
  try {
    const products = await Product.findAll();
    res.json(products);
  } catch (err) {
    console.error('PRODUCTS ERROR:', err);
    res.status(500).json({ error: 'Failed to fetch products' });
  }
});

app.get('/api/products/:id', async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid product ID.' });
    const product = await Product.findByPk(id);
    return product ? res.json(product) : res.status(404).json({ error: "Car not found in the fleet." });
  } catch (err) {
    return res.status(500).json({ error: "Server error" });
  }
});

app.post('/api/products', requireAdmin, upload.single('imageFile'), async (req, res) => {
  try {
    const { payload, error } = extractProductPayload(req.body, req.file, false);
    if (error) return res.status(400).json({ error });
    const newProduct = await Product.create(payload);
    return res.status(201).json({ message: "Success! New car added.", product: newProduct });
  } catch (err) {
    console.error('Create product error:', err);
    return res.status(400).json({ error: "Failed to save product." });
  }
});

app.put('/api/products/:id', requireAdmin, upload.single('imageFile'), async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid product ID.' });
    const { payload, error } = extractProductPayload(req.body, req.file, true);
    if (error) return res.status(400).json({ error });

    const [updated] = await Product.update(payload, { where: { id } });
    if (updated) {
      const updatedProduct = await Product.findByPk(id);
      return res.status(200).json({ message: "Product updated successfully!", product: updatedProduct });
    }
    return res.status(404).json({ error: 'Product not found.' });
  } catch (err) {
    console.error('Update product error:', err);
    return res.status(500).json({ error: 'Failed to update product.' });
  }
});

app.delete('/api/products/:id', requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid product ID.' });
    const deletedCount = await Product.destroy({ where: { id } });
    if (deletedCount === 0) return res.status(404).json({ error: "Product not found." });
    return res.json({ message: `Success! Product #${id} has been removed.` });
  } catch (err) {
    return res.status(500).json({ error: "Server error during deletion." });
  }
});

const checkBanStatus = async ({ email, ipAddress }) => {
  const cleanEmail = email ? String(email).trim().toLowerCase() : null;
  if (PROTECTED_OWNER_EMAIL && cleanEmail === PROTECTED_OWNER_EMAIL) {
    return { banned: false, reason: null };
  }
  const cleanIp = ipAddress ? String(ipAddress).trim() : null;

  if (cleanEmail) {
    const bannedUserByEmail = await User.findOne({
      where: {
        isBanned: true,
        [Op.or]: [
          { email: cleanEmail },
          sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), cleanEmail)
        ]
      }
    });
    if (bannedUserByEmail) return { banned: true, reason: 'email' };

    const bannedIdentityByEmail = await BannedIdentity.findOne({
      where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), cleanEmail)
    });
    if (bannedIdentityByEmail) return { banned: true, reason: 'email' };
  }

  if (cleanIp) {
    const bannedUserByIp = await User.findOne({
      where: { isBanned: true, lastIp: cleanIp }
    });
    if (bannedUserByIp) return { banned: true, reason: 'ip' };

    const bannedIdentityByIp = await BannedIdentity.findOne({
      where: { ipAddress: cleanIp }
    });
    if (bannedIdentityByIp) return { banned: true, reason: 'ip' };
  }

  return { banned: false, reason: null };
};

app.post('/api/register', validateAuthEmailFormat, authLimiter, async (req, res) => {
  const { name, email, password } = req.body;
  try {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (cleanName.length < 2 || cleanName.length > 100) {
      return res.status(400).json({ message: "Name must be between 2 and 100 characters." });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ message: "Please provide a valid email address." });
    }
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
      return res.status(400).json({ message: "Password must be between 6 and 128 characters." });
    }

    const cleanEmail = email.trim().toLowerCase();
    const clientIp = getClientIp(req);

    // 🚀 1. Block banned email addresses and banned IP addresses from creating a new account
    const banStatus = await checkBanStatus({ email: cleanEmail, ipAddress: clientIp });
    if (banStatus.banned) {
      return res.status(403).json({ message: "Access Denied: Unable to register from this account or network." });
    }

    const userExits = await User.findOne({
      where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), cleanEmail)
    });
    if (userExits) {
      if (userExits.isBanned) {
        return res.status(403).json({ message: "Access Denied: Unable to register from this account or network." });
      }
      return res.status(400).json({ message: "This email is already registered." });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const newUser = await User.create({
      name: cleanName,
      email: cleanEmail,
      password: hashedPassword,
      isAdmin: false,
      isBanned: false,
      lastIp: clientIp
    });
    return res.status(201).json({
      message: "Registration successful!",
      user: sanitizeUser(newUser)
    });
  } catch (err) {
    console.error("Register error:", err);
    return res.status(500).json({ message: "Server Error during registration." });
  }
});

app.post('/api/login', validateAuthEmailFormat, authLimiter, async (req, res) => {
  const { email, password } = req.body;
  try {
    if (typeof password !== 'string' || password.length === 0 || password.length > 128) {
      return res.status(401).json({ message: "Invalid credentials", error: "Invalid credentials" });
    }

    const cleanEmail = email.trim().toLowerCase();
    const clientIp = getClientIp(req);

    const user = await User.findOne({
      where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), cleanEmail)
    });

    // Constant-time password verification even if user does not exist
    const hashToCompare = user ? user.password : DUMMY_BCRYPT_HASH;
    const validPassword = await bcrypt.compare(password, hashToCompare);

    if (!user || !validPassword) {
      return res.status(401).json({ message: "Invalid credentials", error: "Invalid credentials" });
    }

    if (user.isBanned && !isProtectedOwner(user)) {
      return res.status(403).json({ message: "Access Denied: Your account has been suspended." });
    }

    if (!user.isAdmin) {
      const banStatus = await checkBanStatus({ email: cleanEmail, ipAddress: clientIp });
      if (banStatus.banned) {
        return res.status(403).json({ message: "Access Denied: Your account or network has been suspended." });
      }
    }

    if (clientIp && user.lastIp !== clientIp) {
      user.lastIp = clientIp;
      await user.save();
    }

    const token = jwt.sign(
      { id: user.id, name: user.name, email: user.email, isAdmin: user.isAdmin },
      getJwtSecret(),
      { expiresIn: '1d', algorithm: 'HS256' }
    );
    res.cookie('token', token, AUTH_COOKIE_OPTIONS);
    return res.json({ message: "Login successful!", user: sanitizeUser(user) });
  } catch (err) {
    console.error("Login error:", err);
    return res.status(500).json({ message: "Server Error" });
  }
});

app.get('/api/users/me', requireAuth, async (req, res) => {
  try {
    const clientIp = getClientIp(req);
    if (clientIp && req.user.lastIp !== clientIp) {
      await User.update({ lastIp: clientIp }, { where: { id: req.user.id } });
      req.user.lastIp = clientIp;
    }
    return res.json({ user: sanitizeUser(req.user) });
  } catch (err) {
    return res.status(500).json({ message: "Failed to load profile." });
  }
});

app.put('/api/users/me', requireAuth, async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    const { name, email, phone, currentPassword, newPassword } = req.body;

    if (name !== undefined && String(name).trim() !== '') {
      const cleanName = String(name).trim();
      if (cleanName.length < 2 || cleanName.length > 100) {
        return res.status(400).json({ message: "Name must be between 2 and 100 characters." });
      }
      user.name = cleanName;
    }

    if (email !== undefined && String(email).trim() !== '') {
      if (!isValidEmail(email)) {
        return res.status(400).json({ message: "Please enter a valid email address." });
      }
      const cleanNewEmail = String(email).trim().toLowerCase();
      if (cleanNewEmail !== String(user.email || '').trim().toLowerCase()) {
        const existingUser = await User.findOne({
          where: {
            id: { [Op.ne]: user.id },
            [Op.and]: [sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), cleanNewEmail)]
          }
        });
        if (existingUser) {
          return res.status(400).json({ message: "This email is already in use by another account." });
        }
        user.email = cleanNewEmail;
      }
    }

    if (phone !== undefined) {
      const cleanPhone = String(phone || '').trim();
      if (cleanPhone.length > 30) {
        return res.status(400).json({ message: "Phone number is too long." });
      }
      user.phone = cleanPhone || null;
    }

    if ((currentPassword && !newPassword) || (!currentPassword && newPassword)) {
      return res.status(400).json({ message: "Please provide both your current password and a new password." });
    }

    if (currentPassword && newPassword) {
      if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
        return res.status(400).json({ message: "Invalid password format." });
      }
      if (newPassword.length < 6 || newPassword.length > 128) {
        return res.status(400).json({ message: "New password must be between 6 and 128 characters long." });
      }
      const validPassword = await bcrypt.compare(currentPassword, user.password);
      if (!validPassword) return res.status(401).json({ message: "Incorrect current password." });

      user.password = await bcrypt.hash(newPassword, 10);
    }

    await user.save();
    const updatedToken = jwt.sign(
      { id: user.id, name: user.name, email: user.email, isAdmin: user.isAdmin },
      getJwtSecret(),
      { expiresIn: '1d', algorithm: 'HS256' }
    );
    res.cookie('token', updatedToken, AUTH_COOKIE_OPTIONS);

    return res.json({
      message: "Account updated successfully!",
      email: user.email,
      user: sanitizeUser(user)
    });
  } catch (err) {
    return res.status(500).json({ message: "Failed to update account.", error: "Failed to update account" });
  }
});

const hashOtpCode = (code) => {
  return crypto.createHmac('sha256', getJwtSecret()).update(String(code)).digest('hex');
};

const verifyOtpCode = async (plainCode, storedHash) => {
  if (!plainCode || !storedHash || typeof plainCode !== 'string' || typeof storedHash !== 'string') {
    return false;
  }
  if (storedHash.startsWith('$2')) {
    return bcrypt.compare(plainCode, storedHash);
  }
  const computed = Buffer.from(hashOtpCode(plainCode), 'utf8');
  const expected = Buffer.from(storedHash, 'utf8');
  if (computed.length !== expected.length) return false;
  return crypto.timingSafeEqual(computed, expected);
};

// 🚀 2FA FORGOT PASSWORD STEP 1: Verify user account & send 6-digit 2FA email code
app.post('/api/auth/forgot-password/request', validateAuthEmailFormat, authLimiter, async (req, res) => {
  const genericSuccessMsg = "If an account exists with that email, a 6-digit 2FA verification code has been sent.";
  try {
    const { email } = req.body;
    const cleanEmail = email.trim().toLowerCase();

    const user = await User.findOne({
      where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), cleanEmail)
    });

    if (!user || (user.isBanned && !isProtectedOwner(user))) {
      return res.json({ message: genericSuccessMsg });
    }

    // Generate cryptographically random 6-digit 2FA verification code (valid for 10 minutes)
    const code = crypto.randomInt(100000, 1000000).toString();
    user.resetCode = hashOtpCode(code);
    user.resetCodeExpires = new Date(Date.now() + 10 * 60 * 1000);
    await user.save();

    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
      return res.status(500).json({ message: "Email service is not configured on the server." });
    }

    const safeUserName = escapeHtml(user.name || 'Driver');
    const mailOptions = {
      from: `"CarTees Security" <${process.env.EMAIL_USER}>`,
      to: user.email,
      subject: `🔐 Your CarTees 2FA Password Reset Code`,
      text: `Hi ${user.name || 'Driver'}, your CarTees 2FA verification code to reset your password is: ${code}. This code expires in 10 minutes.`,
      html: `
        <div style="font-family: 'Helvetica Neue', Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #f4f7f6; padding: 20px;">
          <div style="background-color: #111; padding: 20px; text-align: center; border-radius: 8px 8px 0 0; border-bottom: 4px solid #e74c3c;">
            <h1 style="color: #fff; margin: 0; font-size: 28px; letter-spacing: 1px;">Car<span style="color: #e74c3c;">Tees</span> Security</h1>
          </div>
          <div style="background-color: #fff; padding: 30px; border-radius: 0 0 8px 8px; box-shadow: 0 4px 15px rgba(0,0,0,0.05);">
            <h2 style="color: #111; margin-top: 0; font-size: 22px;">2-Factor Authentication Code 🔐</h2>
            <p style="color: #555; font-size: 16px;">Hi <strong>${safeUserName}</strong>,</p>
            <p style="color: #555; font-size: 16px;">We received a request to reset the password for your CarTees Garage account. Enter the 6-digit verification code below to confirm it's you:</p>
            <div style="margin: 25px 0; padding: 20px; background: #111; color: #fff; text-align: center; font-size: 32px; font-weight: bold; letter-spacing: 8px; border-radius: 6px; border: 2px solid #e74c3c;">
              ${code}
            </div>
            <p style="color: #888; font-size: 14px;">This code is valid for <strong>10 minutes</strong>. If you did not request a password reset, you can safely ignore this email.</p>
          </div>
        </div>
      `
    };

    await transporter.sendMail(mailOptions);
    return res.json({ message: genericSuccessMsg });
  } catch (err) {
    console.error("Forgot password request error:", err);
    return res.status(500).json({ message: "Failed to process verification request. Please try again." });
  }
});

// 🚀 2FA FORGOT PASSWORD STEP 2: Verify 6-digit 2FA code to confirm identity
app.post('/api/auth/forgot-password/verify', authLimiter, async (req, res) => {
  try {
    const { email, code } = req.body;
    const cleanEmail = isValidEmail(email) ? email.trim().toLowerCase() : '';
    const cleanCode = typeof code === 'string' ? code.trim() : '';

    if (!cleanEmail || !/^\d{6}$/.test(cleanCode)) {
      return res.status(400).json({ message: "Please provide a valid email and 6-digit verification code." });
    }

    const user = await User.findOne({
      where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), cleanEmail)
    });

    if (!user || !user.resetCode || !user.resetCodeExpires) {
      return res.status(400).json({ message: "Invalid or expired verification code." });
    }

    if (new Date() > new Date(user.resetCodeExpires)) {
      user.resetCode = null;
      user.resetCodeExpires = null;
      await user.save();
      return res.status(400).json({ message: "Verification code has expired. Please request a new 2FA code." });
    }

    const isCodeValid = await verifyOtpCode(cleanCode, user.resetCode);
    if (!isCodeValid) {
      return res.status(401).json({ message: "Invalid or expired verification code." });
    }

    const resetToken = jwt.sign(
      { id: user.id, email: user.email, purpose: 'password_reset_verified' },
      getJwtSecret(),
      { expiresIn: '10m', algorithm: 'HS256' }
    );

    return res.json({
      verified: true,
      userName: user.name,
      resetToken,
      message: `Identity verified for ${user.name}! You may now set your new password.`
    });
  } catch (err) {
    console.error("Forgot password verify error:", err);
    return res.status(500).json({ message: "Error verifying 2FA code." });
  }
});

// 🚀 2FA FORGOT PASSWORD STEP 3: Save new password after 2FA verification
app.post('/api/auth/forgot-password/reset', authLimiter, async (req, res) => {
  try {
    const { email, code, resetToken, newPassword } = req.body;
    const cleanEmail = isValidEmail(email) ? email.trim().toLowerCase() : '';
    const cleanCode = typeof code === 'string' ? code.trim() : '';

    if (!cleanEmail) {
      return res.status(400).json({ message: "Please provide a valid email address." });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 6 || newPassword.length > 128) {
      return res.status(400).json({ message: "New password must be between 6 and 128 characters long." });
    }

    const user = await User.findOne({
      where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), cleanEmail)
    });

    if (!user) {
      return res.status(400).json({ message: "Invalid or expired verification session." });
    }

    let verifiedByToken = false;
    if (resetToken) {
      const decoded = verifyTokenSafe(resetToken);
      if (decoded && decoded.id === user.id && decoded.purpose === 'password_reset_verified') {
        verifiedByToken = true;
      }
    }

    if (!verifiedByToken) {
      if (!user.resetCode || !user.resetCodeExpires || new Date() > new Date(user.resetCodeExpires)) {
        return res.status(400).json({ message: "Your verification session expired. Please request a new 2FA code." });
      }
      const isCodeValid = await verifyOtpCode(cleanCode, user.resetCode);
      if (!isCodeValid) {
        return res.status(401).json({ message: "Invalid 2FA verification code." });
      }
    }

    user.password = await bcrypt.hash(newPassword, 10);
    user.resetCode = null;
    user.resetCodeExpires = null;
    await user.save();

    if (process.env.EMAIL_USER && process.env.EMAIL_PASS) {
      transporter.sendMail({
        from: `"CarTees Security" <${process.env.EMAIL_USER}>`,
        to: user.email,
        subject: `✅ Your CarTees Password Was Changed`,
        text: `Hi ${user.name}, your CarTees account password was successfully updated via 2-Factor Authentication.`
      }).catch(() => {});
    }

    return res.json({ message: "Password updated successfully! You can now log in with your new password." });
  } catch (err) {
    console.error("Forgot password reset error:", err);
    return res.status(500).json({ message: "Failed to reset password." });
  }
});

app.post('/api/logout', (req, res) => {
  res.clearCookie('token', CLEAR_COOKIE_OPTIONS);
  res.json({ message: "Logged out successfully" });
});

app.get('/api/users', requireAdmin, async (req, res) => {
  try {
    const allUsers = await User.findAll({ attributes: { exclude: SAFE_USER_EXCLUDE } });
    res.json(allUsers.map(u => sanitizeUser(u, { includeAdminFields: true })));
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch users." });
  }
});

app.post('/api/contact', sensitiveWriteLimiter, async (req, res) => {
  try {
    const { name, email, message } = req.body;
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const cleanEmail = isValidEmail(email) ? email.trim() : '';
    const cleanMessage = typeof message === 'string' ? message.trim() : '';

    if (!cleanName || cleanName.length > 100 || !cleanEmail || !cleanMessage || cleanMessage.length > 3000) {
      return res.status(400).json({ message: "Please provide a valid name, email, and message (max 3000 chars)." });
    }

    if (process.env.EMAIL_USER && process.env.EMAIL_PASS) {
      const safeName = escapeHtml(cleanName);
      const safeEmail = escapeHtml(cleanEmail);
      const safeMsg = escapeHtml(cleanMessage).replace(/\n/g, '<br>');
      transporter.sendMail({
        from: `"CarTees Contact" <${process.env.EMAIL_USER}>`,
        to: process.env.EMAIL_USER,
        replyTo: cleanEmail,
        subject: `📩 Contact Form Message from ${cleanName.replace(/[\r\n]+/g, ' ')}`,
        text: `Name: ${cleanName}\nEmail: ${cleanEmail}\n\nMessage:\n${cleanMessage}`,
        html: `<p><strong>Name:</strong> ${safeName}</p><p><strong>Email:</strong> ${safeEmail}</p><hr><p>${safeMsg}</p>`
      }).catch(err => console.error("Contact Email Error:", err));
    }

    return res.json({ message: "✅ Thank you! Your message has been sent." });
  } catch (err) {
    console.error("Contact route error:", err);
    return res.status(500).json({ message: "Failed to send message. Please try again." });
  }
});

app.get('/api/brands', async (req, res) => {
  try { res.json(await Brand.findAll()); }
  catch (err) { res.status(500).json({ error: "Failed to fetch brands" }); }
});

const canUserModifyReview = (review, authUser, req, reviewType) => {
  if (!review) return false;
  if (authUser && authUser.isAdmin) {
    return true;
  }
  if (review.UserId) {
    return Boolean(authUser && Number(authUser.id) === Number(review.UserId));
  }
  const owned = getOwnedGuestReviews(req);
  const ownedIds = reviewType === 'product' ? owned.product : owned.site;
  return ownedIds.includes(Number(review.id));
};

app.get('/api/site-reviews', async (req, res) => {
  try {
    const authUser = await getOptionalAuthUser(req);
    const userAttrs = (authUser && authUser.isAdmin) ? ['id', 'name', 'email', 'isAdmin'] : ['id', 'name'];
    const reviews = await SiteReview.findAll({
      include: [{ model: User, attributes: userAttrs }],
      order: [['createdAt', 'DESC']]
    });
    res.json(reviews);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch site reviews" });
  }
});

app.get('/api/admin/site-reviews', requireAdmin, async (req, res) => {
  try {
    const reviews = await SiteReview.findAll({
      include: [{ model: User, attributes: ['id', 'name', 'email', 'isAdmin'] }],
      order: [['createdAt', 'DESC']]
    });
    res.json(reviews);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch site reviews" });
  }
});

app.post('/api/site-reviews', sensitiveWriteLimiter, async (req, res) => {
  try {
    const authUser = await getOptionalAuthUser(req);
    const { reviewerName, rating, comment } = req.body;
    const parsedRating = parsePositiveInt(rating);
    const cleanComment = typeof comment === 'string' ? comment.trim() : '';
    const cleanName = typeof reviewerName === 'string' ? reviewerName.trim() : '';

    if (!parsedRating || parsedRating < 1 || parsedRating > 5) {
      return res.status(400).json({ error: "Rating must be an integer between 1 and 5." });
    }
    if (!cleanComment || cleanComment.length > 1000) {
      return res.status(400).json({ error: "Review comment must be between 1 and 1000 characters." });
    }
    const finalName = cleanName ? cleanName.slice(0, 100) : (authUser ? authUser.name : "Driver");

    const created = await SiteReview.create({
      reviewerName: finalName,
      rating: parsedRating,
      comment: cleanComment,
      UserId: authUser ? authUser.id : null
    });

    if (!authUser) {
      setOwnedGuestReview(req, res, 'site', created.id);
    }
    return res.status(201).json(created);
  } catch (err) {
    return res.status(400).json({ error: "Failed to add site review" });
  }
});

app.put('/api/site-reviews/:id', sensitiveWriteLimiter, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid review ID." });

    const review = await SiteReview.findByPk(id);
    if (!review) return res.status(404).json({ error: "Review not found." });

    const authUser = await getOptionalAuthUser(req);
    if (!canUserModifyReview(review, authUser, req, 'site')) {
      return res.status(403).json({ error: "Unauthorized: You can only edit your own reviews." });
    }

    const { rating, comment, reviewerName } = req.body;
    if (rating !== undefined) {
      const parsedRating = parsePositiveInt(rating);
      if (!parsedRating || parsedRating < 1 || parsedRating > 5) {
        return res.status(400).json({ error: "Rating must be between 1 and 5." });
      }
      review.rating = parsedRating;
    }
    if (comment !== undefined) {
      const cleanComment = typeof comment === 'string' ? comment.trim() : '';
      if (!cleanComment || cleanComment.length > 1000) {
        return res.status(400).json({ error: "Review comment must be between 1 and 1000 characters." });
      }
      review.comment = cleanComment;
    }
    if (reviewerName !== undefined && typeof reviewerName === 'string' && reviewerName.trim() !== "") {
      review.reviewerName = reviewerName.trim().slice(0, 100);
    }
    if (authUser && !review.UserId) {
      review.UserId = authUser.id;
    }

    await review.save();
    return res.json({ message: "Review updated successfully", review });
  } catch (err) {
    return res.status(500).json({ error: "Failed to update site review" });
  }
});

app.delete('/api/site-reviews/:id', requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid review ID." });
    const deletedCount = await SiteReview.destroy({ where: { id } });
    if (deletedCount === 0) return res.status(404).json({ error: "Review not found." });
    return res.json({ message: `Success! Review #${id} has been removed.` });
  } catch (err) {
    return res.status(500).json({ error: "Server error during review deletion." });
  }
});

app.get('/api/products/:id/reviews', async (req, res) => {
  try {
    const productId = parsePositiveInt(req.params.id);
    if (!productId) return res.status(400).json({ error: "Invalid product ID." });
    const authUser = await getOptionalAuthUser(req);
    const userAttrs = (authUser && authUser.isAdmin) ? ['id', 'name', 'email', 'isAdmin'] : ['id', 'name'];
    const reviews = await ProductReview.findAll({
      where: { ProductId: productId },
      include: [{ model: User, attributes: userAttrs }],
      order: [['createdAt', 'DESC']]
    });
    return res.json(reviews);
  } catch (err) {
    return res.status(500).json({ error: "Failed to fetch product reviews" });
  }
});

app.post('/api/products/:id/reviews', sensitiveWriteLimiter, async (req, res) => {
  try {
    const productId = parsePositiveInt(req.params.id);
    if (!productId) return res.status(400).json({ error: "Invalid product ID." });
    const product = await Product.findByPk(productId);
    if (!product) return res.status(404).json({ error: "Product not found." });

    const { reviewerName, rating, comment } = req.body;
    const parsedRating = parsePositiveInt(rating);
    const cleanComment = typeof comment === 'string' ? comment.trim() : '';
    const cleanName = typeof reviewerName === 'string' ? reviewerName.trim() : '';

    if (!parsedRating || parsedRating < 1 || parsedRating > 5) {
      return res.status(400).json({ error: "Rating must be an integer between 1 and 5." });
    }
    if (!cleanComment || cleanComment.length > 1000) {
      return res.status(400).json({ error: "Review comment must be between 1 and 1000 characters." });
    }

    const authUser = await getOptionalAuthUser(req);
    const finalName = cleanName ? cleanName.slice(0, 100) : (authUser ? authUser.name : "Driver");
    const created = await ProductReview.create({
      ProductId: productId,
      reviewerName: finalName,
      rating: parsedRating,
      comment: cleanComment,
      UserId: authUser ? authUser.id : null
    });

    if (!authUser) {
      setOwnedGuestReview(req, res, 'product', created.id);
    }
    return res.status(201).json(created);
  } catch (err) {
    return res.status(400).json({ error: "Failed to add product review" });
  }
});

app.get(['/api/admin/product-reviews', '/api/product-reviews'], requireAdmin, async (req, res) => {
  try {
    const reviews = await ProductReview.findAll({
      include: [
        { model: Product, attributes: ['id', 'name', 'image', 'category', 'price'] },
        { model: User, attributes: ['id', 'name', 'email', 'isAdmin'] }
      ],
      order: [['createdAt', 'DESC']]
    });
    res.json(reviews);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch all product reviews" });
  }
});

app.delete(['/api/admin/product-reviews/:id', '/api/product-reviews/:id'], requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid product review ID." });
    const deletedCount = await ProductReview.destroy({ where: { id } });
    if (deletedCount === 0) return res.status(404).json({ error: "Product review not found." });
    return res.json({ message: `Success! Product Review #${id} has been removed.` });
  } catch (err) {
    return res.status(500).json({ error: "Server error during product review deletion." });
  }
});

app.put(['/api/product-reviews/:id', '/api/products/:productId/reviews/:id'], sensitiveWriteLimiter, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid review ID." });

    const review = await ProductReview.findByPk(id);
    if (!review) return res.status(404).json({ error: "Review not found." });

    const authUser = await getOptionalAuthUser(req);
    if (!canUserModifyReview(review, authUser, req, 'product')) {
      return res.status(403).json({ error: "Unauthorized: You can only edit your own reviews." });
    }

    const { rating, comment, reviewerName } = req.body;
    if (rating !== undefined) {
      const parsedRating = parsePositiveInt(rating);
      if (!parsedRating || parsedRating < 1 || parsedRating > 5) {
        return res.status(400).json({ error: "Rating must be between 1 and 5." });
      }
      review.rating = parsedRating;
    }
    if (comment !== undefined) {
      const cleanComment = typeof comment === 'string' ? comment.trim() : '';
      if (!cleanComment || cleanComment.length > 1000) {
        return res.status(400).json({ error: "Review comment must be between 1 and 1000 characters." });
      }
      review.comment = cleanComment;
    }
    if (reviewerName !== undefined && typeof reviewerName === 'string' && reviewerName.trim() !== "") {
      review.reviewerName = reviewerName.trim().slice(0, 100);
    }
    if (authUser && !review.UserId) {
      review.UserId = authUser.id;
    }

    await review.save();
    return res.json({ message: "Product review updated successfully", review });
  } catch (err) {
    return res.status(500).json({ error: "Failed to update product review" });
  }
});

app.get('/api/orders/me', requireAuth, async (req, res) => {
  try {
    const orders = await Order.findAll({
      where: { UserId: req.user.id },
      include: [OrderItem],
      order: [['createdAt', 'DESC']]
    });
    return res.json(orders);
  } catch (err) {
    return res.status(500).json({ error: "Failed to fetch order history." });
  }
});

app.put('/api/orders/me/:id/cancel', requireAuth, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid order ID." });

    const order = await Order.findOne({ where: { id, UserId: req.user.id } });
    if (!order) return res.status(404).json({ message: "Order not found" });

    if (order.status !== 'Processing') {
      return res.status(400).json({ message: "Only 'Processing' orders can be cancelled." });
    }

    order.status = 'Cancelled';
    await order.save();
    return res.json({ message: "Order cancelled successfully", order });
  } catch (err) {
    return res.status(500).json({ error: "Failed to cancel order" });
  }
});

app.get('/api/addresses/me', requireAuth, async (req, res) => {
  try {
    const addresses = await Address.findAll({
      where: { UserId: req.user.id },
      order: [['isDefault', 'DESC'], ['createdAt', 'DESC']]
    });
    return res.json(addresses);
  } catch (err) {
    return res.status(500).json({ error: "Failed to fetch addresses" });
  }
});

app.post('/api/addresses/me', requireAuth, async (req, res) => {
  try {
    const { firstName, lastName, phone, street, city, governorate } = req.body;
    const clean = {
      firstName: typeof firstName === 'string' ? firstName.trim().slice(0, 80) : '',
      lastName: typeof lastName === 'string' ? lastName.trim().slice(0, 80) : '',
      phone: typeof phone === 'string' ? phone.trim().slice(0, 30) : '',
      street: typeof street === 'string' ? street.trim().slice(0, 200) : '',
      city: typeof city === 'string' ? city.trim().slice(0, 80) : '',
      governorate: typeof governorate === 'string' ? governorate.trim().slice(0, 80) : ''
    };
    if (!clean.firstName || !clean.lastName || !clean.phone || !clean.street || !clean.city || !clean.governorate) {
      return res.status(400).json({ error: "All address fields are required." });
    }
    const count = await Address.count({ where: { UserId: req.user.id } });
    const created = await Address.create({ ...clean, UserId: req.user.id, isDefault: count === 0 });
    return res.status(201).json(created);
  } catch (err) {
    return res.status(500).json({ error: "Failed to save address" });
  }
});

app.put('/api/addresses/:id/default', requireAuth, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid address ID." });

    const address = await Address.findOne({ where: { id, UserId: req.user.id } });
    if (!address) return res.status(404).json({ message: "Address not found" });

    await Address.update({ isDefault: false }, { where: { UserId: req.user.id } });
    address.isDefault = true;
    await address.save();
    return res.json({ message: "Default address updated successfully!" });
  } catch (err) {
    return res.status(500).json({ error: "Failed to set default address" });
  }
});

app.post('/api/promo/validate', sensitiveWriteLimiter, async (req, res) => {
  try {
    const { code } = req.body;
    const cleanCode = typeof code === 'string' ? code.trim().toUpperCase() : '';
    if (!cleanCode || cleanCode.length > 50) {
      return res.status(400).json({ message: "Please enter a valid promo code." });
    }

    const promo = await PromoCode.findOne({
      where: { code: cleanCode, isActive: true }
    });

    if (!promo) {
      return res.status(404).json({ message: "Invalid or expired promo code." });
    }

    return res.json({
      message: "Promo applied successfully!",
      discountPercent: promo.discountPercent,
      code: promo.code
    });
  } catch (err) {
    return res.status(500).json({ error: "Failed to validate promo code." });
  }
});

app.post('/api/create-checkout-session', sensitiveWriteLimiter, async (req, res) => {
  try {
    const origin = getSafeOrigin(req);
    const { cart, payment, promoCode, shippingInfo } = req.body;
    if (!Array.isArray(cart) || cart.length === 0 || cart.length > 50) {
      return res.status(400).json({ error: "Cart is empty or invalid." });
    }

    const paymentMethod = (payment === 'cod' || payment === 'card') ? payment : null;
    if (payment !== undefined && !paymentMethod) {
      return res.status(400).json({ error: "Invalid payment method." });
    }
    const finalPayment = paymentMethod || 'card';

    const authUser = await getOptionalAuthUser(req);
    const userId = authUser ? authUser.id : null;
    const user = authUser;

    // Validate every cart item against authoritative Product prices in the database
    const verifiedItems = [];
    for (const rawItem of cart) {
      if (!rawItem || typeof rawItem !== 'object') {
        return res.status(400).json({ error: "Invalid cart item." });
      }
      const quantity = parsePositiveInt(rawItem.quantity);
      if (!quantity || quantity > 99) {
        return res.status(400).json({ error: "Item quantity must be between 1 and 99." });
      }
      const cleanSize = typeof rawItem.size === 'string' ? rawItem.size.trim().toUpperCase() : '';
      if (!cleanSize || cleanSize.length > 10 || !/^[A-Z0-9\-]+$/.test(cleanSize)) {
        return res.status(400).json({ error: "Invalid product size selected." });
      }

      const itemProductId = parsePositiveInt(rawItem.id);
      const itemName = typeof rawItem.name === 'string' ? rawItem.name.trim() : '';
      let dbProduct = null;
      if (itemProductId) {
        dbProduct = await Product.findByPk(itemProductId);
      } else if (itemName) {
        dbProduct = await Product.findOne({ where: { name: itemName } });
      }
      if (!dbProduct) {
        return res.status(400).json({ error: "One or more products in your cart are unavailable." });
      }
      const unitPrice = Number(dbProduct.price);
      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        return res.status(400).json({ error: "Invalid product pricing configuration." });
      }

      verifiedItems.push({
        name: dbProduct.name,
        size: cleanSize,
        price: unitPrice,
        quantity
      });
    }

    // Resolve shipping info from selected saved address (ownership-checked), guest form, or default user address
    let addrSource = null;
    if (shippingInfo && shippingInfo.addressId !== undefined) {
      if (!userId) {
        return res.status(401).json({ error: "Authentication required for saved addresses." });
      }
      const addrId = parsePositiveInt(shippingInfo.addressId);
      if (!addrId) {
        return res.status(400).json({ error: "Invalid saved address selected." });
      }
      addrSource = await Address.findOne({ where: { id: addrId, UserId: userId } });
      if (!addrSource) {
        return res.status(403).json({ error: "Selected shipping address was not found." });
      }
    } else if (shippingInfo && typeof shippingInfo === 'object' && (shippingInfo.street || shippingInfo.firstName || shippingInfo.phone)) {
      addrSource = shippingInfo;
    } else if (userId) {
      addrSource = await Address.findOne({
        where: { UserId: userId },
        order: [['isDefault', 'DESC'], ['createdAt', 'DESC']]
      });
    }

    const firstName = addrSource && typeof addrSource.firstName === 'string' ? addrSource.firstName.trim().slice(0, 80) : '';
    const lastName = addrSource && typeof addrSource.lastName === 'string' ? addrSource.lastName.trim().slice(0, 80) : '';
    const street = addrSource && typeof addrSource.street === 'string' ? addrSource.street.trim().slice(0, 200) : '';
    const city = addrSource && typeof addrSource.city === 'string' ? addrSource.city.trim().slice(0, 80) : '';
    const governorate = addrSource && typeof addrSource.governorate === 'string' ? addrSource.governorate.trim().slice(0, 80) : '';
    const phone = addrSource && typeof addrSource.phone === 'string' ? addrSource.phone.trim().slice(0, 30) : '';

    const resolvedName = [firstName, lastName].filter(Boolean).join(' ') || (user ? user.name : 'Guest Customer');
    const resolvedEmail = user
      ? user.email
      : (shippingInfo && isValidEmail(shippingInfo.email) ? shippingInfo.email.trim().toLowerCase() : null);
    const resolvedPhone = phone || (user ? user.phone : null) || null;
    const resolvedAddress = [street, city, governorate].filter(Boolean).join(', ') || (user ? user.address : null) || null;

    const subtotal = verifiedItems.reduce((sum, item) => sum + (item.price * item.quantity), 0);
    let discountPercent = 0;
    let appliedPromoCode = null;

    if (typeof promoCode === 'string' && promoCode.trim()) {
      const cleanPromo = promoCode.trim().toUpperCase().slice(0, 50);
      const promo = await PromoCode.findOne({ where: { code: cleanPromo, isActive: true } });
      if (promo) {
        const pct = Number(promo.discountPercent);
        if (Number.isFinite(pct) && pct > 0 && pct <= 100) {
          discountPercent = pct;
          appliedPromoCode = promo.code;
        }
      }
    }

    const discountMultiplier = 1 - (discountPercent / 100);
    const total = Number((subtotal * discountMultiplier).toFixed(2));

    const newOrder = await Order.create({
      totalAmount: total,
      status: 'Processing',
      paymentMethod: finalPayment,
      UserId: userId || null,
      customerName: resolvedName,
      customerEmail: resolvedEmail,
      customerPhone: resolvedPhone,
      shippingAddress: resolvedAddress
    });

    let emailItemsHtml = '';
    let adminItemsHtml = '';

    for (const item of verifiedItems) {
      await OrderItem.create({
        name: item.name,
        size: item.size,
        price: item.price,
        quantity: item.quantity,
        OrderId: newOrder.id
      });

      const safeItemName = escapeHtml(item.name);
      const safeItemSize = escapeHtml(item.size);
      emailItemsHtml += `
        <tr style="border-bottom: 1px solid #eee;">
          <td style="padding: 15px 0; color: #555;"><strong>${safeItemName}</strong><br><small style="color: #888;">Size: ${safeItemSize}</small></td>
          <td style="padding: 15px 0; color: #555; text-align: center;">${item.quantity}</td>
          <td style="padding: 15px 0; color: #555; text-align: right;">LE ${(item.price * item.quantity).toFixed(2)}</td>
        </tr>
      `;
      adminItemsHtml += `<li>${item.quantity}x ${safeItemName} (Size: ${safeItemSize})</li>`;
    }

    if (process.env.EMAIL_USER && process.env.EMAIL_PASS) {
      const safeCustomerName = escapeHtml(resolvedName);
      const safeCustomerEmail = escapeHtml(resolvedEmail);
      const safeCustomerPhone = escapeHtml(resolvedPhone);
      const safeShippingAddr = escapeHtml(resolvedAddress);
      const safePromoLabel = appliedPromoCode ? escapeHtml(appliedPromoCode) : '';
      const safePaymentLabel = escapeHtml(finalPayment);

      if (resolvedEmail) {
        const customerMailOptions = {
          from: `"CarTees Store" <${process.env.EMAIL_USER}>`,
          to: resolvedEmail,
          subject: `Order Confirmed! #${newOrder.id} - CarTees`,
          text: `Hi ${resolvedName}, your order #${newOrder.id} for LE ${total.toFixed(2)} is confirmed!`,
          html: `
            <div style="font-family: 'Helvetica Neue', Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #f4f7f6; padding: 20px;">
              <div style="background-color: #111; padding: 20px; text-align: center; border-radius: 8px 8px 0 0; border-bottom: 4px solid #145214;">
                <h1 style="color: #fff; margin: 0; font-size: 28px; letter-spacing: 1px;">Car<span style="color: #4CAF50;">Tees</span></h1>
              </div>
              <div style="background-color: #fff; padding: 30px; border-radius: 0 0 8px 8px; box-shadow: 0 4px 15px rgba(0,0,0,0.05);">
                <h2 style="color: #111; margin-top: 0; font-size: 22px;">Order Confirmed! 🏁</h2>
                <p style="color: #555; font-size: 16px;">Hi ${safeCustomerName},</p>
                <p style="color: #555; font-size: 16px;">Your order <strong>#${newOrder.id}</strong> is locked in. Our pit crew is getting it ready for the track.</p>
                
                <table style="width: 100%; border-collapse: collapse; margin-top: 25px; margin-bottom: 25px;">
                  <thead>
                    <tr style="border-bottom: 2px solid #111; text-align: left;">
                      <th style="padding: 10px 0; color: #111; text-transform: uppercase; font-size: 0.9em;">Item</th>
                      <th style="padding: 10px 0; color: #111; text-transform: uppercase; font-size: 0.9em; text-align: center;">Qty</th>
                      <th style="padding: 10px 0; color: #111; text-transform: uppercase; font-size: 0.9em; text-align: right;">Price</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${emailItemsHtml}
                  </tbody>
                </table>
                
                <div style="text-align: right; font-size: 18px; color: #111; padding-top: 15px; border-top: 2px solid #eee;">
                  <strong>Grand Total: <span style="color: #145214;">LE ${total.toFixed(2)}</span></strong>
                </div>
                <p style="color: #888; font-size: 14px; text-align: right; margin-top: 5px; text-transform: uppercase;">Payment: ${safePaymentLabel}</p>
                ${safePromoLabel ? `<p style="color: #e74c3c; font-size: 14px; text-align: right; margin-top: 5px; font-weight: bold;">Promo Code Applied: ${safePromoLabel}</p>` : ''}
                
                <p style="color: #555; font-size: 16px; margin-top: 40px;">See you on the track,<br><strong style="color: #111;">The CarTees Team</strong></p>
              </div>
            </div>
          `
        };
        transporter.sendMail(customerMailOptions).catch(err => console.error("Customer Email Error:", err));
      }

      const adminMailOptions = {
        from: `"CarTees System" <${process.env.EMAIL_USER}>`,
        to: process.env.EMAIL_USER,
        subject: `🚨 NEW ORDER #${newOrder.id} - LE ${total.toFixed(2)}`,
        text: `New order from ${resolvedName}. Total: LE ${total.toFixed(2)}${resolvedAddress ? ` | Address: ${resolvedAddress}` : ''}`,
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background: #fff; border: 2px solid #e74c3c; border-radius: 8px;">
            <h2 style="color: #e74c3c; border-bottom: 1px solid #eee; padding-bottom: 10px; margin-top:0;">🚨 New Order Received! (#${newOrder.id})</h2>
            <p><strong>Customer:</strong> ${safeCustomerName}${safeCustomerEmail ? ` (${safeCustomerEmail})` : ' (Guest)'}</p>
            ${safeCustomerPhone ? `<p><strong>Phone:</strong> ${safeCustomerPhone}</p>` : ''}
            ${safeShippingAddr ? `<p><strong>Shipping Address:</strong> ${safeShippingAddr}</p>` : ''}
            <p><strong>Total:</strong> LE ${total.toFixed(2)}</p>
            <p><strong>Payment Method:</strong> <span style="text-transform: uppercase;">${safePaymentLabel}</span></p>
            ${safePromoLabel ? `<p><strong>Promo Code Used:</strong> <span style="color: #e74c3c;">${safePromoLabel}</span></p>` : ''}
            <h3 style="margin-bottom: 5px;">Items Ordered:</h3>
            <ul style="background: #f9f9f9; padding: 15px 30px; border-radius: 4px; border: 1px solid #ddd;">
              ${adminItemsHtml}
            </ul>
            <p style="margin-top: 20px;"><a href="${origin}/admin" style="display: inline-block; padding: 12px 20px; background: #111; color: #fff; text-decoration: none; border-radius: 4px; font-weight: bold;">Go to Admin Dashboard</a></p>
          </div>
        `
      };

      transporter.sendMail(adminMailOptions).catch(err => console.error("Admin Email Error:", err));
    }

    if (finalPayment === 'cod') {
      return res.json({
        url: userId ? '/profile.html#orders' : `/index.html?orderConfirmed=${newOrder.id}`,
        orderId: newOrder.id
      });
    }

    const lineItems = verifiedItems.map(item => ({
      price_data: {
        currency: 'egp',
        product_data: { name: `${item.name} (Size: ${item.size})` },
        unit_amount: Math.round((item.price * discountMultiplier) * 100)
      },
      quantity: item.quantity,
    }));

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: lineItems,
      mode: 'payment',
      success_url: userId ? `${origin}/profile.html?paid=1#orders` : `${origin}/index.html?orderConfirmed=${newOrder.id}`,
      cancel_url: `${origin}/checkout.html`,
    });

    return res.json({ url: session.url });
  } catch (err) {
    console.error("Checkout error:", err);
    return res.status(500).json({ error: "Failed to create checkout session" });
  }
});

// --- ZONE 6: ADMIN SUPERPOWERS & STATS ---
const VALID_ORDER_STATUSES = new Set(['Processing', 'Shipped', 'Delivered', 'Cancelled']);

app.get('/api/admin/stats', requireAdmin, async (req, res) => {
  try {
    const totalOrders = await Order.count();
    const totalRevenue = await Order.sum('totalAmount', {
      where: { status: { [Op.ne]: 'Cancelled' } }
    });
    const allItems = await OrderItem.findAll({
      include: [{
        model: Order,
        where: { status: { [Op.ne]: 'Cancelled' } },
        attributes: []
      }]
    });
    const salesCount = {};
    allItems.forEach(item => { salesCount[item.name] = (salesCount[item.name] || 0) + item.quantity; });
    let topSeller = 'N/A';
    let maxQty = 0;
    for (const [name, qty] of Object.entries(salesCount)) {
      if (qty > maxQty) { maxQty = qty; topSeller = name; }
    }
    res.json({ totalOrders, totalRevenue: totalRevenue || 0, topSeller });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch admin stats" });
  }
});

app.get('/api/admin/orders', requireAdmin, async (req, res) => {
  try {
    res.json(await Order.findAll({
      include: [{ model: User, attributes: ['id', 'name', 'email', 'phone'] }, { model: OrderItem }],
      order: [['createdAt', 'DESC']]
    }));
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch admin orders" });
  }
});

app.put('/api/admin/orders/:id/status', requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid order ID." });

    const newStatus = typeof req.body.status === 'string' ? req.body.status.trim() : '';
    if (!VALID_ORDER_STATUSES.has(newStatus)) {
      return res.status(400).json({ message: "Invalid order status." });
    }

    const order = await Order.findByPk(id);
    if (!order) return res.status(404).json({ message: "Order not found" });

    order.status = newStatus;
    await order.save();
    return res.json({ message: "Order status updated successfully!", order });
  } catch (err) {
    return res.status(500).json({ error: "Failed to update order status" });
  }
});

app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    const users = await User.findAll({
      attributes: { exclude: SAFE_USER_EXCLUDE },
      order: [['createdAt', 'DESC']]
    });
    res.json(users.map(u => sanitizeUser(u, { includeAdminFields: true })));
  } catch (error) {
    console.error("Error fetching users:", error);
    res.status(500).json({ error: "Failed to fetch users" });
  }
});

app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  try {
    const targetUserId = parsePositiveInt(req.params.id);
    if (!targetUserId) {
      return res.status(400).json({ error: "Invalid user ID." });
    }

    const targetUser = await User.findByPk(targetUserId, { attributes: { exclude: SAFE_USER_EXCLUDE } });
    if (!targetUser) {
      return res.status(404).json({ error: "User not found." });
    }

    if (isProtectedOwner(targetUser)) {
      return res.status(403).json({ error: "Access Denied: This is the primary protected owner account and cannot be deleted." });
    }

    if (targetUserId === req.user.id) {
      return res.status(400).json({ error: "You cannot delete your own admin account." });
    }

    if (targetUser.isBanned) {
      const cleanEmail = targetUser.email ? targetUser.email.trim().toLowerCase() : null;
      const existingBan = await BannedIdentity.findOne({
        where: {
          [Op.or]: [
            { userId: targetUser.id },
            ...(cleanEmail ? [{ email: cleanEmail }] : [])
          ]
        }
      });
      if (!existingBan) {
        await BannedIdentity.create({
          userId: targetUser.id,
          email: cleanEmail,
          ipAddress: targetUser.lastIp || null,
          reason: 'Deleted while banned'
        });
      }
    }

    await targetUser.destroy();
    return res.json({ message: "User deleted successfully." });
  } catch (error) {
    console.error("Error deleting user:", error);
    return res.status(500).json({ error: "Failed to delete user" });
  }
});

// 🚀 TOGGLE ADMIN STATUS
app.put('/api/admin/users/:id/toggle-admin', requireAdmin, async (req, res) => {
  try {
    const targetUserId = parsePositiveInt(req.params.id);
    if (!targetUserId) return res.status(400).json({ error: "Invalid user ID." });

    const user = await User.findByPk(targetUserId, { attributes: { exclude: SAFE_USER_EXCLUDE } });
    if (!user) return res.status(404).json({ error: "User not found." });

    if (isProtectedOwner(user)) {
      return res.status(403).json({ error: "Access Denied: This is the primary protected owner account and cannot be demoted." });
    }

    if (targetUserId === req.user.id) {
      return res.status(400).json({ error: "You cannot change your own admin privileges." });
    }

    user.isAdmin = !user.isAdmin;
    await user.save();
    return res.json({
      message: "Admin status updated successfully.",
      user: sanitizeUser(user, { includeAdminFields: true })
    });
  } catch (err) {
    return res.status(500).json({ error: "Failed to update admin status." });
  }
});

// 🚀 TOGGLE BAN STATUS (Bans User Account + Email + IP Address)
app.put('/api/admin/users/:id/toggle-ban', requireAdmin, async (req, res) => {
  try {
    const targetUserId = parsePositiveInt(req.params.id);
    if (!targetUserId) return res.status(400).json({ error: "Invalid user ID." });

    const user = await User.findByPk(targetUserId, { attributes: { exclude: SAFE_USER_EXCLUDE } });
    if (!user) return res.status(404).json({ error: "User not found." });

    if (isProtectedOwner(user)) {
      return res.status(403).json({ error: "Access Denied: This is the primary protected owner account and cannot be banned." });
    }

    if (targetUserId === req.user.id) {
      return res.status(400).json({ error: "You cannot ban your own admin account." });
    }

    user.isBanned = !user.isBanned;
    await user.save();

    const cleanEmail = user.email ? user.email.trim().toLowerCase() : null;

    if (user.isBanned) {
      await BannedIdentity.destroy({
        where: {
          [Op.or]: [
            { userId: user.id },
            ...(cleanEmail ? [{ email: cleanEmail }] : [])
          ]
        }
      });
      await BannedIdentity.create({
        userId: user.id,
        email: cleanEmail,
        ipAddress: user.lastIp || null,
        reason: `Banned by Admin #${req.user.id}`
      });
    } else {
      const orConditions = [{ userId: user.id }];
      if (cleanEmail) orConditions.push({ email: cleanEmail });
      if (user.lastIp) orConditions.push({ ipAddress: user.lastIp });
      await BannedIdentity.destroy({
        where: { [Op.or]: orConditions }
      });
    }

    return res.json({
      message: user.isBanned
        ? `User ${user.name} has been banned (Email & IP blocked).`
        : `User ${user.name} has been unbanned.`,
      user: sanitizeUser(user, { includeAdminFields: true })
    });
  } catch (err) {
    console.error("Toggle ban error:", err);
    return res.status(500).json({ error: "Failed to update ban status." });
  }
});

app.get('/api/admin/promos', requireAdmin, async (req, res) => {
  try {
    res.json(await PromoCode.findAll({ order: [['createdAt', 'DESC']] }));
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch promo codes" });
  }
});

app.post('/api/admin/promos', requireAdmin, async (req, res) => {
  try {
    const { code, discountPercent } = req.body;
    const cleanCode = typeof code === 'string' ? code.trim().toUpperCase() : '';
    if (!/^[A-Z0-9_-]{2,40}$/.test(cleanCode)) {
      return res.status(400).json({ error: "Promo code must be 2-40 characters (letters, numbers, - or _)." });
    }
    const parsedDiscount = parsePositiveInt(discountPercent);
    if (!parsedDiscount || parsedDiscount < 1 || parsedDiscount > 100) {
      return res.status(400).json({ error: "Discount percent must be an integer between 1 and 100." });
    }

    const newPromo = await PromoCode.create({
      code: cleanCode,
      discountPercent: parsedDiscount
    });
    return res.status(201).json(newPromo);
  } catch (err) {
    return res.status(400).json({ error: "Failed to create promo code. It might already exist." });
  }
});

app.delete('/api/admin/promos/:id', requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid promo code ID." });
    const deletedCount = await PromoCode.destroy({ where: { id } });
    if (deletedCount === 0) return res.status(404).json({ error: "Promo code not found." });
    return res.json({ message: "Promo code deleted" });
  } catch (err) {
    return res.status(500).json({ error: "Failed to delete promo code" });
  }
});

// --- GLOBAL ERROR HANDLER ---
app.use((err, req, res, next) => {
  if (!err) return next();
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ message: 'Invalid JSON payload.', error: 'Invalid JSON payload.' });
  }
  if (err.name === 'MulterError') {
    return res.status(400).json({ message: 'File upload error (max 5MB image).', error: 'File upload error (max 5MB image).' });
  }
  if (err.status === 403 || err.message === 'Not allowed by CORS') {
    return res.status(403).json({ message: 'Forbidden origin.', error: 'Forbidden origin.' });
  }
  if (err.status === 400) {
    return res.status(400).json({ message: err.message || 'Bad request.', error: err.message || 'Bad request.' });
  }
  console.error('Unhandled Server Error:', err.message);
  return res.status(500).json({ message: 'Internal server error.', error: 'Internal server error.' });
});

// --- ZONE 7: START THE ENGINE ---
if (process.env.NODE_ENV !== 'production') {
    app.listen(PORT, () => { console.log(`🚀 REVVO Server flying at http://localhost:${PORT}`); });
}

module.exports = app;