/**
 * FruitBowl Expense Tracker — Production Backend
 * Stack: Node.js + Express + MongoDB Atlas (Mongoose)
 * Run: npm start
 */

const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// ─── Middleware ────────────────────────────────────────────────────────────────
app.use(helmet());
app.use(cors({ origin: process.env.ALLOWED_ORIGINS?.split(',') || '*' }));
app.use(express.json({ limit: '10kb' }));
app.use(morgan('combined'));

// Rate limiting: 100 requests per 15 min per IP
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 100 });
app.use('/api/', limiter);

// ─── MongoDB Connection ────────────────────────────────────────────────────────
mongoose.connect(process.env.MONGODB_URI, {
  useNewUrlParser: true,
  useUnifiedTopology: true,
  serverSelectionTimeoutMS: 5000,
  socketTimeoutMS: 45000,
})
.then(() => console.log('✅ MongoDB Atlas connected'))
.catch(err => { console.error('❌ MongoDB connection error:', err); process.exit(1); });

// ─── Schemas & Models ──────────────────────────────────────────────────────────

// Individual Expense
const expenseSchema = new mongoose.Schema({
  date: { type: String, required: true, index: true },   // 'YYYY-MM-DD'
  emoji: { type: String, default: '🍌' },
  name: { type: String, required: true, trim: true, maxlength: 100 },
  amount: { type: Number, required: true, min: 0 },
  note: { type: String, trim: true, maxlength: 500, default: '' },
  addedBy: { type: String, required: true, trim: true, maxlength: 50 },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});
expenseSchema.pre('save', function(next) { this.updatedAt = new Date(); next(); });
expenseSchema.pre('findOneAndUpdate', function(next) { this.set({ updatedAt: new Date() }); next(); });

// Daily Summary (written at midnight)
const dailySummarySchema = new mongoose.Schema({
  date: { type: String, required: true, unique: true },
  totalAmount: { type: Number, required: true },
  entryCount: { type: Number, required: true },
  breakdown: [{ name: String, amount: Number, emoji: String, note: String, addedBy: String, createdAt: Date }],
  lockedAt: { type: Date, default: Date.now },
});

const Expense = mongoose.model('Expense', expenseSchema);
const DailySummary = mongoose.model('DailySummary', dailySummarySchema);

// ─── Helpers ──────────────────────────────────────────────────────────────────
const isValidDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(d));

const isDayClosed = (dateStr) => {
  const now = new Date();
  const dayEnd = new Date(dateStr);
  dayEnd.setDate(dayEnd.getDate() + 1);
  dayEnd.setHours(0, 0, 0, 0);
  return now >= dayEnd;
};

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// ─── Routes ───────────────────────────────────────────────────────────────────

// Health check
app.get('/health', (req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));

// GET /api/expenses?date=YYYY-MM-DD — fetch all expenses for a day
app.get('/api/expenses', asyncHandler(async (req, res) => {
  const { date } = req.query;
  if (!date || !isValidDate(date)) return res.status(400).json({ error: 'Invalid or missing date (YYYY-MM-DD)' });

  const expenses = await Expense.find({ date }).sort({ createdAt: 1 }).lean();
  const total = expenses.reduce((s, e) => s + e.amount, 0);
  const closed = isDayClosed(date);

  // If closed, also try to get the locked summary
  let summary = null;
  if (closed) summary = await DailySummary.findOne({ date }).lean();

  res.json({ date, closed, expenses, total, summary });
}));

// POST /api/expenses — add a new expense
app.post('/api/expenses', asyncHandler(async (req, res) => {
  const { date, emoji, name, amount, note, addedBy } = req.body;

  if (!date || !isValidDate(date)) return res.status(400).json({ error: 'Invalid date' });
  if (!name?.trim()) return res.status(400).json({ error: 'Name is required' });
  if (amount == null || isNaN(amount) || amount < 0) return res.status(400).json({ error: 'Valid amount required' });
  if (!addedBy?.trim()) return res.status(400).json({ error: 'addedBy is required' });
  if (isDayClosed(date)) return res.status(403).json({ error: 'This day is closed. No new expenses allowed.' });

  const expense = await Expense.create({ date, emoji: emoji || '🍌', name: name.trim(), amount: Number(amount), note: note?.trim() || '', addedBy: addedBy.trim() });
  res.status(201).json(expense);
}));

// PATCH /api/expenses/:id — edit an expense
app.patch('/api/expenses/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: 'Invalid ID' });

  const existing = await Expense.findById(id);
  if (!existing) return res.status(404).json({ error: 'Expense not found' });
  if (isDayClosed(existing.date)) return res.status(403).json({ error: 'Cannot edit — day is closed.' });

  const allowed = ['emoji', 'name', 'amount', 'note', 'addedBy'];
  const updates = {};
  allowed.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
  if (updates.amount !== undefined) updates.amount = Number(updates.amount);

  const updated = await Expense.findByIdAndUpdate(id, updates, { new: true, runValidators: true });
  res.json(updated);
}));

// DELETE /api/expenses/:id — delete an expense
app.delete('/api/expenses/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: 'Invalid ID' });

  const existing = await Expense.findById(id);
  if (!existing) return res.status(404).json({ error: 'Expense not found' });
  if (isDayClosed(existing.date)) return res.status(403).json({ error: 'Cannot delete — day is closed.' });

  await existing.deleteOne();
  res.json({ message: 'Deleted successfully' });
}));

// GET /api/summary?month=YYYY-MM — monthly summary
app.get('/api/summary', asyncHandler(async (req, res) => {
  const { month } = req.query;
  if (!month || !/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'Invalid month (YYYY-MM)' });

  const expenses = await Expense.find({ date: { $regex: `^${month}` } }).lean();
  const total = expenses.reduce((s, e) => s + e.amount, 0);

  // Group by day
  const byDay = {};
  expenses.forEach(e => {
    if (!byDay[e.date]) byDay[e.date] = { date: e.date, total: 0, count: 0 };
    byDay[e.date].total += e.amount;
    byDay[e.date].count += 1;
  });

  // Group by partner
  const byPartner = {};
  expenses.forEach(e => {
    if (!byPartner[e.addedBy]) byPartner[e.addedBy] = 0;
    byPartner[e.addedBy] += e.amount;
  });

  res.json({ month, total, days: Object.values(byDay).sort((a, b) => a.date.localeCompare(b.date)), byPartner });
}));

// POST /api/lock-day — called by cron at midnight to lock a day
app.post('/api/lock-day', asyncHandler(async (req, res) => {
  // In production, protect this with a secret header
  const secret = req.headers['x-cron-secret'];
  if (secret !== process.env.CRON_SECRET) return res.status(401).json({ error: 'Unauthorized' });

  const { date } = req.body;
  if (!date || !isValidDate(date)) return res.status(400).json({ error: 'Invalid date' });

  const expenses = await Expense.find({ date }).lean();
  const total = expenses.reduce((s, e) => s + e.amount, 0);

  const summary = await DailySummary.findOneAndUpdate(
    { date },
    { date, totalAmount: total, entryCount: expenses.length, breakdown: expenses, lockedAt: new Date() },
    { upsert: true, new: true }
  );

  res.json({ message: `Day ${date} locked.`, summary });
}));

// ─── Global Error Handler ──────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('❌ Error:', err);
  const status = err.status || 500;
  res.status(status).json({ error: err.message || 'Internal server error' });
});

app.listen(PORT, () => console.log(`🚀 FruitBowl API running on port ${PORT}`));

module.exports = app;
