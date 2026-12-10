'use strict';
// Test doubles: an in-memory database with the Prisma calls the pendant code uses,
// and a very small HTTP router with the Express calls it uses.
const http = require('http');

const RELATIONS = {
  reminder: { medicine: ['medicine', 'medicine_id'], user: ['user', 'user_id'] },
  pendantDevice: { user: ['user', 'user_id'] },
  familyMember: { member: ['user', 'member_id'] }
};
const DEFAULTS = {
  pendantDevice: {
    last_seen_at: null, offline_notified_at: null, telegram_chat_ids: null, hr_low: 45, hr_high: 130,
    spo2_low: 90, fall_detect: true, phone_delay_minutes: 15, offline_alert: false
  },
  pendantEvent: { notified: 0, acknowledged_at: null, bpm: null, spo2: null, message: null },
  pendantCommand: { done_at: null, text: null },
  reminder: { is_active: true, call_status: 'pending' },
  doseEvent: { snooze_until: null }
};
const COMPOUND = { reminder_id_due_at: ['reminder_id', 'due_at'], device_id_uid: ['device_id', 'uid'] };

const plain = v => (v instanceof Date ? v.getTime() : v);

function matches(row, where = {}) {
  return Object.entries(where).every(([key, cond]) => {
    if (COMPOUND[key]) return matches(row, cond);
    const value = row[key] === undefined ? null : row[key];
    if (cond === null || typeof cond !== 'object' || cond instanceof Date) return plain(value) === plain(cond);
    return Object.entries(cond).every(([op, x]) => {
      if (op === 'in') return x.includes(value);
      if (value === null) return false;
      if (op === 'lte') return plain(value) <= plain(x);
      if (op === 'gte') return plain(value) >= plain(x);
      if (op === 'lt') return plain(value) < plain(x);
      if (op === 'gt') return plain(value) > plain(x);
      throw new Error('Unsupported operator ' + op);
    });
  });
}

function createDb(clock = () => new Date()) {
  const tables = {};
  const db = {};
  const names = ['user', 'medicine', 'reminder', 'familyMember', 'pendantDevice', 'pendantCommand',
    'pendantEvent', 'pendantVital', 'doseEvent', 'activityLog'];
  let nextId = 1;
  for (const name of names) {
    const rows = tables[name] = [];
    const expand = (row, include) => {
      if (!row) return null;
      const out = { ...row };
      for (const key of Object.keys(include || {})) {
        const [table, fk] = RELATIONS[name][key];
        out[key] = { ...tables[table].find(r => r.id === row[fk]) };
      }
      return out;
    };
    const find = ({ where, include, orderBy, take } = {}) => {
      let out = rows.filter(r => matches(r, where));
      if (orderBy) {
        const [key, dir] = Object.entries(orderBy)[0];
        out = [...out].sort((a, b) => (plain(a[key]) > plain(b[key]) ? 1 : -1) * (dir === 'desc' ? -1 : 1));
      }
      return out.slice(0, take).map(r => expand(r, include));
    };
    const create = async ({ data }) => {
      const row = { id: nextId++, created_at: clock(), ...DEFAULTS[name], ...data };
      rows.push(row);
      return { ...row };
    };
    db[name] = {
      rows,
      create,
      findMany: async args => find(args),
      findFirst: async args => find(args)[0] || null,
      findUnique: async args => find(args)[0] || null,
      update: async ({ where, data }) => {
        const row = rows.find(r => matches(r, where));
        if (!row) throw new Error(`${name} record not found`);
        Object.assign(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }) => {
        const found = rows.filter(r => matches(r, where));
        found.forEach(r => Object.assign(r, data));
        return { count: found.length };
      },
      upsert: async ({ where, update, create: data }) => {
        const row = rows.find(r => matches(r, where));
        if (row) return { ...Object.assign(row, update) };
        return create({ data });
      },
      delete: async ({ where }) => rows.splice(rows.findIndex(r => matches(r, where)), 1)[0],
      deleteMany: async ({ where }) => {
        let count = 0;
        for (let i = rows.length - 1; i >= 0; i--) {
          if (matches(rows[i], where)) { rows.splice(i, 1); count++; }
        }
        return { count };
      }
    };
  }
  return db;
}

function createApp() {
  const routes = [];
  const app = {};
  for (const method of ['get', 'post', 'put', 'delete']) {
    app[method] = (path, ...handlers) => {
      const keys = [];
      const pattern = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
      routes.push({ method: method.toUpperCase(), pattern, keys, handlers });
    };
  }
  app.listen = () => new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', async () => {
        const url = new URL(req.url, 'http://x');
        const route = routes.find(r => r.method === req.method && r.pattern.test(url.pathname));
        if (!route) { res.statusCode = 404; return res.end(); }
        const raw = Buffer.concat(chunks);
        req.path = url.pathname;
        req.query = Object.fromEntries(url.searchParams);
        const values = route.pattern.exec(url.pathname).slice(1);
        req.params = Object.fromEntries(route.keys.map((k, i) => [k, values[i]]));
        req.body = String(req.headers['content-type']).includes('json') ? JSON.parse(raw.toString() || '{}') : raw;
        res.status = code => { res.statusCode = code; return res; };
        res.set = (k, v) => { res.setHeader(k, v); return res; };
        res.type = t => res.set('Content-Type', t);
        res.send = body => res.end(body);
        res.json = body => res.type('application/json').send(JSON.stringify(body));
        for (const handler of route.handlers) {
          let advanced = false;
          await handler(req, res, () => { advanced = true; });
          if (!advanced) break;
        }
      });
    });
    server.listen(0, () => resolve(server));
  });
  return app;
}

const express = { raw: () => (req, res, next) => next() };

module.exports = { createDb, createApp, express };
