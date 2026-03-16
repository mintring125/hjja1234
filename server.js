const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { getStudentsByClass } = require('./students');

const app = express();
const LANDING_ALIASES = ['/\uD669\uC9C0\uC911\uC559\uC0C1\uB2F4'];
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '202611';
const ADMIN_DELETE_KEY = process.env.ADMIN_DELETE_KEY || '2026';
const CLASS_ACCESS_SECRET = process.env.CLASS_ACCESS_SECRET || 'class-access-2026';
const DB_FILE = process.env.DB_FILE
  ? path.resolve(process.env.DB_FILE)
  : path.join(__dirname, 'bookings.json');
const VALID_GRADES = new Set([1, 2, 3, 4, 5, 6]);
const VALID_CLASSES_BY_GRADE = {
  1: new Set([1]),
  2: new Set([1]),
  3: new Set([1, 2]),
  4: new Set([1, 2]),
  5: new Set([1, 2]),
  6: new Set([1, 2]),
};
const VALID_DATES = new Set(['2026-03-30', '2026-03-31', '2026-04-01', '2026-04-02', '2026-04-03']);
const VALID_TIME_SLOTS = new Set([
  '14:30-14:50',
  '14:50-15:20',
  '15:20-15:40',
  '15:40-16:00',
  '16:00-16:20',
  '16:20-16:40'
]);
const CONSULTATION_TYPES = new Set(['새학년 학교 적응', '교우관계', '학업문제']);

// ─── JSON File DB (no native modules needed) ───────────────────────────────

function loadDB() {
  if (!fs.existsSync(DB_FILE)) return { bookings: [], nextId: 1 };
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    return { bookings: [], nextId: 1 };
  }
}

function ensureDBDir() {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
}

function saveDB(data) {
  ensureDBDir();
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, DB_FILE);  // atomic on same filesystem
}

// Simple async write mutex to prevent concurrent writes
let writeLock = false;
const writeQueue = [];

function withLock(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      if (writeLock) { writeQueue.push(run); return; }
      writeLock = true;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        writeLock = false;
        if (writeQueue.length > 0) writeQueue.shift()();
      });
    };
    run();
  });
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function hashPassword(pw) {
  return crypto.createHash('sha256').update(pw).digest('hex');
}

function maskName(name) {
  if (!name || name.length === 0) return '○○○';
  return name.charAt(0) + '○○';
}

function normalizeGradeClass(grade, classNum) {
  const g = Number.parseInt(grade, 10);
  const c = Number.parseInt(classNum, 10);
  if (!Number.isInteger(g) || !Number.isInteger(c)) return null;
  if (!VALID_GRADES.has(g) || !VALID_CLASSES_BY_GRADE[g].has(c)) return null;
  return { grade: g, classNum: c };
}

function isValidSlot(date, timeStart, timeEnd) {
  if (!VALID_DATES.has(date)) return false;
  return VALID_TIME_SLOTS.has(`${timeStart}-${timeEnd}`);
}

function normalizeConsultationType(type) {
  const trimmed = String(type || '').trim();
  return CONSULTATION_TYPES.has(trimmed) ? trimmed : '';
}

function normalizeConsultationMethod(method) {
  return String(method || '').trim() === '전화' ? '전화' : '방문';
}

function findStudentByName(grade, classNum, studentName) {
  const trimmed = String(studentName || '').trim();
  if (!trimmed) return null;
  const students = getStudentsByClass(grade, classNum);
  const exact = students.find(s => s.name === trimmed);
  if (exact) return exact;

  // 성(첫 글자)을 생략해 입력한 경우도 허용 (예: "소미" -> "김소미")
  return students.find(s => s.name.length >= 2 && s.name.slice(1) === trimmed) || null;
}

function createClassAccessToken(grade, classNum, studentName) {
  const payload = {
    g: grade,
    c: classNum,
    n: studentName,
    exp: Date.now() + 6 * 60 * 60 * 1000
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', CLASS_ACCESS_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyClassAccessToken(token, grade, classNum, studentName) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [encoded, sig] = parts;
  const expected = crypto.createHmac('sha256', CLASS_ACCESS_SECRET).update(encoded).digest('base64url');
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (payload.exp < Date.now()) return false;
    return payload.g === grade && payload.c === classNum && payload.n === studentName;
  } catch {
    return false;
  }
}

function createRateLimiter({ windowMs, max }) {
  const bucket = new Map();
  return (req, res, next) => {
    const key = `${req.path}|${req.ip}`;
    const now = Date.now();
    const current = bucket.get(key);
    if (!current || now > current.resetAt) {
      bucket.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (current.count >= max) {
      return res.status(429).json({ error: '요청이 너무 많습니다. 잠시 후 다시 시도해주세요.' });
    }
    current.count += 1;
    next();
  };
}

// ─── SSE ────────────────────────────────────────────────────────────────────

const clients = new Map(); // key: "grade-classNum" | "all"

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.write('data: connected\n\n');

  const { grade, class_num } = req.query;
  const key = (grade && class_num) ? `${grade}-${class_num}` : 'all';
  if (!clients.has(key)) clients.set(key, new Set());
  clients.get(key).add(res);

  req.on('close', () => {
    clients.get(key)?.delete(res);
  });
});

function broadcastUpdate(grade, classNum) {
  const keys = [`${grade}-${classNum}`, 'all'];
  keys.forEach(key => {
    clients.get(key)?.forEach(c => c.write('event: update\ndata: refresh\n\n'));
  });
}

// ─── Express setup ──────────────────────────────────────────────────────────

app.use(express.json({ limit: '10kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));
app.get(LANDING_ALIASES, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const bookingLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 20 });
const adminLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 30 });
app.use('/api/admin', adminLimiter);

// ─── Routes ─────────────────────────────────────────────────────────────────

app.get('/health', (req, res) => {
  res.json({ ok: true });
});

// GET /api/slots?grade=3&class_num=2
app.get('/api/slots', (req, res) => {
  const parsed = normalizeGradeClass(req.query.grade, req.query.class_num);
  if (!parsed) return res.status(400).json({ error: '올바른 학년/반 정보를 입력해주세요.' });
  const { grade, classNum } = parsed;
  const studentName = String(req.query.student_name || '').trim();
  const accessToken = req.query.access_token;
  if (!verifyClassAccessToken(accessToken, grade, classNum, studentName))
    return res.status(401).json({ error: '학급 입장 인증이 필요합니다.' });

  const db = loadDB();
  const rows = db.bookings.filter(b => b.grade === grade && b.class_num === classNum);
  res.json(rows.map(b => ({
    date: b.date,
    time_start: b.time_start,
    time_end: b.time_end,
    student_name_masked: maskName(b.student_name),
    consultation_type: b.consultation_type
  })));
});

// POST /api/enter-class
app.post('/api/enter-class', bookingLimiter, (req, res) => {
  const { grade, class_num, student_name } = req.body;
  const parsed = normalizeGradeClass(grade, class_num);
  if (!parsed) return res.status(400).json({ error: '올바른 학년/반 정보를 입력해주세요.' });

  const student = findStudentByName(parsed.grade, parsed.classNum, student_name);
  if (!student) return res.status(403).json({ error: '해당 반 명단에서 학생을 찾을 수 없습니다.' });

  const token = createClassAccessToken(parsed.grade, parsed.classNum, student.name);
  res.json({ success: true, student_name: student.name, access_token: token });
});

// GET /api/counts — booking count per class
app.get('/api/counts', (req, res) => {
  const db = loadDB();
  const map = {};
  db.bookings.forEach(b => {
    const key = `${b.grade}-${b.class_num}`;
    map[key] = (map[key] || 0) + 1;
  });
  const result = Object.entries(map).map(([key, count]) => {
    const [grade, class_num] = key.split('-').map(Number);
    return { grade, class_num, count };
  });
  res.json(result);
});

// POST /api/book
app.post('/api/book', bookingLimiter, async (req, res) => {
  const {
    grade, class_num, date, time_start, time_end, student_name, guardian_relation,
    password, consultation_type, consultation_custom, consultation_method, phone_number, access_token
  } = req.body;
  const parsed = normalizeGradeClass(grade, class_num);

  if (!parsed || !date || !time_start || !time_end || !student_name || !password || !access_token)
    return res.status(400).json({ error: '모든 필드를 입력해주세요.' });
  if (!isValidSlot(date, time_start, time_end))
    return res.status(400).json({ error: '예약 가능한 날짜/시간이 아닙니다.' });
  if (!/^\d{4}$/.test(password))
    return res.status(400).json({ error: '비밀번호는 숫자 4자리여야 합니다.' });

  const { grade: gradeNum, classNum } = parsed;
  const studentName = String(student_name || '').trim();
  if (!verifyClassAccessToken(access_token, gradeNum, classNum, studentName))
    return res.status(401).json({ error: '학급 입장 인증이 만료되었습니다. 다시 입장해주세요.' });
  const student = findStudentByName(gradeNum, classNum, studentName);
  if (!student) return res.status(400).json({ error: '학급 명단에서 학생을 찾을 수 없습니다.' });
  const guardianRelation = String(guardian_relation || '').trim();
  if (!guardianRelation) {
    return res.status(400).json({ error: '학생과의 관계를 입력해주세요.' });
  }
  if (guardianRelation.length > 20) {
    return res.status(400).json({ error: '학생과의 관계는 20자 이내로 입력해주세요.' });
  }
  const normalizedType = normalizeConsultationType(consultation_type);
  const customType = String(consultation_custom || '').trim();
  const finalConsultationType = normalizedType || customType;
  const finalConsultationMethod = normalizeConsultationMethod(consultation_method);
  const finalPhoneNumber = String(phone_number || '').trim();
  if (!finalConsultationType) {
    return res.status(400).json({ error: '상담 유형을 선택하거나 직접 입력해주세요.' });
  }
  if (finalConsultationType.length > 30) {
    return res.status(400).json({ error: '상담 유형은 30자 이내로 입력해주세요.' });
  }
  if (finalConsultationMethod === '전화') {
    if (!finalPhoneNumber) {
      return res.status(400).json({ error: '전화상담은 연락처를 입력해주세요.' });
    }
    if (!/^[0-9-]{9,13}$/.test(finalPhoneNumber)) {
      return res.status(400).json({ error: '전화번호 형식이 올바르지 않습니다.' });
    }
  }

  try {
    await withLock(() => {
      const db = loadDB();
      const exists = db.bookings.find(
        b => b.grade === gradeNum && b.class_num === classNum &&
             b.date === date && b.time_start === time_start
      );
      if (exists) throw Object.assign(new Error('DUPLICATE'), { code: 409 });

      db.bookings.push({
        id: db.nextId++,
        grade: gradeNum,
        class_num: classNum,
        date,
        time_start,
        time_end,
        student_name: student.name,
        guardian_relation: guardianRelation,
        password_hash: hashPassword(password),
        consultation_method: finalConsultationMethod,
        phone_number: finalConsultationMethod === '전화' ? finalPhoneNumber : '',
        consultation_type: finalConsultationType,
        created_at: new Date().toISOString()
      });
      saveDB(db);
    });
    broadcastUpdate(gradeNum, classNum);
    res.json({ success: true, message: '예약이 완료되었습니다!' });
  } catch (err) {
    if (err.code === 409)
      return res.status(409).json({ error: '다른 분이 방금 예약하셨습니다. 다른 시간을 선택해주세요.' });
    console.error(err);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
});

// POST /api/cancel
app.post('/api/cancel', bookingLimiter, async (req, res) => {
  const { grade, class_num, date, time_start, student_name, password, access_token } = req.body;
  const parsed = normalizeGradeClass(grade, class_num);
  if (!parsed || !date || !time_start || !password)
    return res.status(400).json({ error: '모든 필드를 입력해주세요.' });
  if (!/^\d{4}$/.test(password))
    return res.status(400).json({ error: '비밀번호는 숫자 4자리여야 합니다.' });
  if (!VALID_DATES.has(date) || !/^\d{2}:\d{2}$/.test(time_start))
    return res.status(400).json({ error: '예약 정보가 올바르지 않습니다.' });
  const { grade: gradeNum, classNum } = parsed;
  const isMasterCancel = password === ADMIN_DELETE_KEY;
  const trimmedName = String(student_name || '').trim();

  if (!isMasterCancel) {
    if (!trimmedName || !access_token)
      return res.status(400).json({ error: '모든 필드를 입력해주세요.' });
    if (!verifyClassAccessToken(access_token, gradeNum, classNum, trimmedName))
      return res.status(401).json({ error: '학급 입장 인증이 만료되었습니다. 다시 입장해주세요.' });
  }

  try {
    await withLock(() => {
      const db = loadDB();
      const idx = db.bookings.findIndex(
        b => b.grade === gradeNum && b.class_num === classNum &&
             b.date === date && b.time_start === time_start
      );
      if (idx === -1) throw Object.assign(new Error('NOT_FOUND'), { code: 404 });
      const booking = db.bookings[idx];
      if (!isMasterCancel && (booking.student_name !== trimmedName || booking.password_hash !== hashPassword(password)))
        throw Object.assign(new Error('FORBIDDEN'), { code: 403 });
      db.bookings.splice(idx, 1);
      saveDB(db);
    });
    broadcastUpdate(gradeNum, classNum);
    res.json({ success: true, message: isMasterCancel ? '마스터키로 예약이 취소되었습니다.' : '예약이 취소되었습니다.' });
  } catch (err) {
    if (err.code === 404) return res.status(404).json({ error: '해당 예약을 찾을 수 없습니다.' });
    if (err.code === 403) return res.status(403).json({ error: '이름 또는 비밀번호가 일치하지 않습니다.' });
    console.error(err);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
});

// GET /api/admin/bookings?grade=&class_num=
app.get('/api/admin/bookings', (req, res) => {
  if (req.headers['x-admin-password'] !== ADMIN_PASSWORD)
    return res.status(401).json({ error: '관리자 비밀번호가 올바르지 않습니다.' });

  const db = loadDB();
  let rows = db.bookings.map(b => ({
    id: b.id, grade: b.grade, class_num: b.class_num,
    date: b.date, time_start: b.time_start, time_end: b.time_end,
    student_name: b.student_name, guardian_relation: b.guardian_relation || '-',
    consultation_method: b.consultation_method || '방문',
    phone_number: b.phone_number || '',
    consultation_type: b.consultation_type,
    created_at: b.created_at
  }));

  const { grade, class_num } = req.query;
  if ((grade && !class_num) || (!grade && class_num))
    return res.status(400).json({ error: '학년과 반을 함께 지정해주세요.' });
  if (grade && class_num) {
    const parsed = normalizeGradeClass(grade, class_num);
    if (!parsed) return res.status(400).json({ error: '올바른 학년/반 정보를 입력해주세요.' });
    rows = rows.filter(b => b.grade === parsed.grade && b.class_num === parsed.classNum);
  }

  rows.sort((a, b) => a.grade - b.grade || a.class_num - b.class_num || a.date.localeCompare(b.date) || a.time_start.localeCompare(b.time_start));
  res.json(rows);
});

// POST /api/admin/cancel
app.post('/api/admin/cancel', async (req, res) => {
  if (req.headers['x-admin-password'] !== ADMIN_PASSWORD)
    return res.status(401).json({ error: '관리자 비밀번호가 올바르지 않습니다.' });

  const { id, master_key } = req.body;
  if (String(master_key || '') !== ADMIN_DELETE_KEY)
    return res.status(403).json({ error: '마스터키가 올바르지 않습니다.' });
  let gradeNum, classNum;
  try {
    await withLock(() => {
      const db = loadDB();
      const idx = db.bookings.findIndex(b => b.id === parseInt(id));
      if (idx === -1) throw Object.assign(new Error('NOT_FOUND'), { code: 404 });
      gradeNum = db.bookings[idx].grade;
      classNum = db.bookings[idx].class_num;
      db.bookings.splice(idx, 1);
      saveDB(db);
    });
    broadcastUpdate(gradeNum, classNum);
    res.json({ success: true });
  } catch (err) {
    if (err.code === 404) return res.status(404).json({ error: '해당 예약을 찾을 수 없습니다.' });
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
});

// GET /api/admin/stats
app.get('/api/admin/stats', (req, res) => {
  if (req.headers['x-admin-password'] !== ADMIN_PASSWORD)
    return res.status(401).json({ error: '관리자 비밀번호가 올바르지 않습니다.' });

  const db = loadDB();
  const map = {};
  db.bookings.forEach(b => {
    const key = `${b.grade}-${b.class_num}`;
    map[key] = (map[key] || 0) + 1;
  });
  const byClass = Object.entries(map).map(([key, count]) => {
    const [grade, class_num] = key.split('-').map(Number);
    return { grade, class_num, count };
  }).sort((a, b) => a.grade - b.grade || a.class_num - b.class_num);

res.json({ byClass, total: db.bookings.length });
});

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/') || path.extname(req.path)) return next();
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  ensureDBDir();
  console.log(`\n✅ 학부모 상담 예약 서버 실행 중`);
  console.log(`   학부모 페이지: http://localhost:${PORT}`);
  console.log(`   관리자 페이지: http://localhost:${PORT}/admin.html`);
  console.log(`   예약 데이터 파일: ${DB_FILE}`);
  console.log(`   관리자 비밀번호: ${ADMIN_PASSWORD}\n`);
});


