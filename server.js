require('dotenv').config();
const express = require('express');
const Database = require('better-sqlite3');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const cron = require('node-cron');
const XLSX = require('xlsx');

const app = express();
const PORT = process.env.PORT || 3001;
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || '';
const LOGIN_USER = process.env.LOGIN_USER || 'admin';
const LOGIN_PASS = process.env.LOGIN_PASS || 'greencar2024';
const SESSION_SECRET = process.env.SESSION_SECRET || 'crm-autos-secret-2024';

const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const upload = multer({ dest: uploadsDir, limits: { fileSize: 10 * 1024 * 1024 } });

app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '10mb' }));
app.use('/uploads', express.static(uploadsDir));

// ─── AUTH MIDDLEWARE ──────────────────────────────────────────────
const sessions = new Set();

function auth(req, res, next) {
  const token = req.headers['x-session-token'] || req.query.token;
  if (sessions.has(token)) return next();
  res.status(401).json({ error: 'Não autorizado' });
}

app.post('/api/login', (req, res) => {
  const { usuario, senha } = req.body;
  if (usuario === LOGIN_USER && senha === LOGIN_PASS) {
    const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    sessions.add(token);
    setTimeout(() => sessions.delete(token), 24 * 60 * 60 * 1000); // 24h
    return res.json({ ok: true, token });
  }
  res.status(401).json({ error: 'Usuário ou senha incorretos' });
});

app.post('/api/logout', (req, res) => {
  const token = req.headers['x-session-token'];
  sessions.delete(token);
  res.json({ ok: true });
});

// Serve frontend sem autenticação
app.use(express.static(path.join(__dirname, 'frontend')));

// Todas as rotas /api/* precisam de auth, exceto /api/login
app.use('/api', (req, res, next) => {
  if (req.path === '/login') return next();
  auth(req, res, next);
});

// ─── BANCO ────────────────────────────────────────────────────────
const db = new Database(path.join(__dirname, 'crm.db'));
db.exec(`
  PRAGMA journal_mode=WAL;

  CREATE TABLE IF NOT EXISTS leads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nome TEXT NOT NULL,
    telefone TEXT NOT NULL,
    email TEXT,
    carro_interesse TEXT,
    parcela_max REAL,
    tem_troca INTEGER DEFAULT 0,
    carro_troca TEXT,
    etiqueta TEXT DEFAULT 'geral',
    temperatura TEXT DEFAULT 'morno',
    estagio TEXT DEFAULT 'novo',
    origem TEXT DEFAULT 'Meta Ads',
    observacoes TEXT,
    ai_score INTEGER DEFAULT 0,
    ai_insight TEXT,
    ai_sugestao TEXT,
    duplicado INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS fluxos_enviados (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id INTEGER NOT NULL,
    fluxo_nome TEXT NOT NULL,
    enviado_em TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS anotacoes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id INTEGER NOT NULL,
    conteudo TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS veiculos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    marca TEXT NOT NULL,
    modelo TEXT NOT NULL,
    ano TEXT,
    versao TEXT,
    cor TEXT,
    km INTEGER DEFAULT 0,
    preco REAL,
    parcela_estimada REAL,
    status TEXT DEFAULT 'disponivel',
    descricao TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS fluxos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nome TEXT NOT NULL,
    descricao TEXT,
    etiqueta TEXT,
    ativo INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS ai_relatorios (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tipo TEXT NOT NULL,
    conteudo TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
`);

// Seed fluxos padrão
if (db.prepare('SELECT COUNT(*) as n FROM fluxos').get().n === 0) {
  const ins = db.prepare('INSERT INTO fluxos (nome, descricao, etiqueta) VALUES (?,?,?)');
  ins.run('Boas-vindas geral', 'Primeiro contato — vídeo da loja', 'geral');
  ins.run('Apresentação Ka', 'Vídeo + fotos do Ka', 'Ka');
  ins.run('Apresentação Cruze', 'Vídeo + fotos do Cruze', 'Cruze');
  ins.run('Proposta financiamento', 'Simulação de parcelas personalizada', null);
  ins.run('Follow-up 48h', 'Retorno para leads parados', null);
  ins.run('Carro chegou — match', 'Aviso de novo veículo compatível', null);
  ins.run('Fechamento', 'Documentação e próximos passos', null);
}

// ─── IA ───────────────────────────────────────────────────────────
async function claudeAI(prompt, maxTokens = 600) {
  if (!ANTHROPIC_KEY) return null;
  try {
    const r = await axios.post('https://api.anthropic.com/v1/messages', {
      model: 'claude-haiku-4-5-20251001',
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: prompt }]
    }, {
      headers: { 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      timeout: 30000
    });
    return r.data.content[0].text;
  } catch (e) {
    console.error('IA erro:', e?.response?.data?.error?.message || e.message);
    return null;
  }
}

// ─── IA: ANALISAR CONVERSA ────────────────────────────────────────
app.post('/api/ia/analisar-conversa', async (req, res) => {
  const { conversa } = req.body;
  if (!conversa) return res.status(400).json({ error: 'Conversa obrigatória' });
  const prompt = `Você é especialista em vendas de carros usados. Analise esta conversa e retorne APENAS JSON válido sem markdown:

${conversa}

{"carro_interesse":"marca modelo ou null","parcela_max":numero_ou_null,"tem_troca":true_ou_false,"carro_troca":"ou null","etiqueta":"Ka ou Cruze ou HB20 ou Onix ou Toro ou geral","temperatura":"quente ou morno ou frio","estagio":"novo ou interessado ou pediu_proposta ou em_negociacao ou sumiu","resumo":"1 frase","proximo_passo":"ação concreta agora","fluxo_sugerido":"nome do fluxo"}`;
  const txt = await claudeAI(prompt, 400);
  if (!txt) return res.json({ erro: 'IA indisponível', resumo: 'Configure ANTHROPIC_API_KEY' });
  try { res.json(JSON.parse(txt.replace(/```json|```/g, '').trim())); }
  catch { res.json({ resumo: txt }); }
});

// ─── IA: SCORE DO LEAD ────────────────────────────────────────────
app.post('/api/ia/analisar-lead/:id', async (req, res) => {
  const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!lead) return res.status(404).json({ error: 'Não encontrado' });
  const fluxos = db.prepare('SELECT fluxo_nome FROM fluxos_enviados WHERE lead_id=?').all(lead.id);
  const diasParado = Math.floor((Date.now() - new Date(lead.updated_at)) / 86400000);
  const prompt = `Analise este lead de venda de carros. Retorne APENAS JSON sem markdown:
Nome:${lead.nome} Carro:${lead.carro_interesse||'?'} Parcela:R$${lead.parcela_max||'?'} Troca:${lead.tem_troca?'sim':'não'} Temp:${lead.temperatura} Estágio:${lead.estagio} Parado:${diasParado}d Fluxos:${fluxos.map(f=>f.fluxo_nome).join(',')||'nenhum'}
{"score":0a10,"insight":"análise 1 frase","sugestao":"ação específica agora","urgencia":"alta ou media ou baixa"}`;
  const txt = await claudeAI(prompt, 200);
  if (!txt) return res.json({ score: 0, insight: 'IA indisponível', sugestao: '', urgencia: 'baixa' });
  try {
    const data = JSON.parse(txt.replace(/```json|```/g, '').trim());
    db.prepare('UPDATE leads SET ai_score=?, ai_insight=?, ai_sugestao=? WHERE id=?')
      .run(data.score || 0, data.insight || '', data.sugestao || '', lead.id);
    res.json(data);
  } catch { res.json({ score: 0, insight: txt, sugestao: '', urgencia: 'baixa' }); }
});

// ─── IA: ANÁLISE BATCH ────────────────────────────────────────────
app.post('/api/ia/analisar-todos', async (req, res) => {
  const leads = db.prepare(`SELECT * FROM leads WHERE estagio NOT IN ('fechado','perdido') LIMIT 20`).all();
  res.json({ message: `Analisando ${leads.length} leads em background...`, total: leads.length });
  (async () => {
    for (const lead of leads) {
      const diasParado = Math.floor((Date.now() - new Date(lead.updated_at)) / 86400000);
      const fluxos = db.prepare('SELECT fluxo_nome FROM fluxos_enviados WHERE lead_id=?').all(lead.id);
      const prompt = `Lead de carros. JSON sem markdown: Nome:${lead.nome} Carro:${lead.carro_interesse||'?'} Parcela:${lead.parcela_max||'?'} Temp:${lead.temperatura} Estágio:${lead.estagio} Parado:${diasParado}d
{"score":0a10,"insight":"1 frase","sugestao":"ação agora","urgencia":"alta/media/baixa"}`;
      const txt = await claudeAI(prompt, 150);
      if (txt) {
        try {
          const d = JSON.parse(txt.replace(/```json|```/g, '').trim());
          db.prepare('UPDATE leads SET ai_score=?, ai_insight=?, ai_sugestao=? WHERE id=?')
            .run(d.score || 0, d.insight || '', d.sugestao || '', lead.id);
        } catch {}
      }
      await new Promise(r => setTimeout(r, 600));
    }
  })();
});

// ─── IA: RELATÓRIO DIÁRIO ─────────────────────────────────────────
async function gerarRelatorioDiario() {
  if (!ANTHROPIC_KEY) return;
  const total = db.prepare('SELECT COUNT(*) as n FROM leads').get().n;
  const quentes = db.prepare(`SELECT COUNT(*) as n FROM leads WHERE temperatura='quente'`).get().n;
  const parados = db.prepare(`SELECT COUNT(*) as n FROM leads WHERE updated_at < datetime('now','-2 days','localtime') AND estagio NOT IN ('fechado','perdido')`).get().n;
  const fechados = db.prepare(`SELECT COUNT(*) as n FROM leads WHERE estagio='fechado'`).get().n;
  const semana = db.prepare(`SELECT COUNT(*) as n FROM leads WHERE created_at >= datetime('now','-7 days','localtime')`).get().n;
  const por_etiqueta = db.prepare('SELECT etiqueta, COUNT(*) as total FROM leads GROUP BY etiqueta ORDER BY total DESC LIMIT 5').all();
  const topLeads = db.prepare(`SELECT nome,carro_interesse,parcela_max,estagio,ai_score FROM leads WHERE temperatura='quente' AND estagio!='fechado' ORDER BY ai_score DESC LIMIT 5`).all();

  const prompt = `Você é consultor de vendas de carros. Gere um relatório diário MOTIVADOR e ACIONÁVEL.

DADOS:
- Total leads: ${total} | Quentes: ${quentes} | Parados +48h: ${parados} | Fechados: ${fechados} | Esta semana: ${semana}
- Por etiqueta: ${por_etiqueta.map(e => `${e.etiqueta}:${e.total}`).join(', ')}
- Top leads quentes: ${topLeads.map(l => `${l.nome}(${l.carro_interesse||'?'},score:${l.ai_score})`).join('; ')}

Gere em português:
1. RESUMO DO DIA (2 frases)
2. 3 AÇÕES PRIORITÁRIAS PARA HOJE (específicas)
3. OPORTUNIDADES (leads que merecem atenção especial)
4. DICA DO DIA

Seja direto e prático.`;

  const txt = await claudeAI(prompt, 800);
  if (txt) {
    db.prepare('INSERT INTO ai_relatorios (tipo, conteudo) VALUES (?,?)').run('diario', txt);
    console.log('✅ Relatório IA gerado');
  }
}

cron.schedule('0 8 * * *', gerarRelatorioDiario);

app.get('/api/ia/relatorio', (req, res) => {
  const r = db.prepare('SELECT * FROM ai_relatorios ORDER BY created_at DESC LIMIT 1').get();
  res.json(r || { conteudo: 'Nenhum relatório gerado ainda. Clique em "Gerar análise IA".' });
});

app.post('/api/ia/relatorio/gerar', async (req, res) => {
  res.json({ message: 'Gerando relatório...' });
  await gerarRelatorioDiario();
});

// ─── LEADS ────────────────────────────────────────────────────────
app.get('/api/leads', (req, res) => {
  const { temperatura, etiqueta, troca, parcela_max, estagio, busca, ordenar } = req.query;
  let q = `SELECT l.*,
    (SELECT COUNT(*) FROM fluxos_enviados WHERE lead_id=l.id) as total_fluxos,
    (SELECT fluxo_nome FROM fluxos_enviados WHERE lead_id=l.id ORDER BY enviado_em DESC LIMIT 1) as ultimo_fluxo,
    (SELECT enviado_em FROM fluxos_enviados WHERE lead_id=l.id ORDER BY enviado_em DESC LIMIT 1) as ultimo_fluxo_em
    FROM leads l WHERE 1=1`;
  const p = [];
  if (temperatura) { q += ' AND l.temperatura=?'; p.push(temperatura); }
  if (etiqueta) { q += ' AND l.etiqueta=?'; p.push(etiqueta); }
  if (troca === '1') q += ' AND l.tem_troca=1';
  if (estagio) { q += ' AND l.estagio=?'; p.push(estagio); }
  if (parcela_max) { q += ' AND (l.parcela_max IS NULL OR l.parcela_max<=?)'; p.push(Number(parcela_max)); }
  if (busca) { q += ' AND (l.nome LIKE ? OR l.carro_interesse LIKE ? OR l.telefone LIKE ?)'; p.push(`%${busca}%`, `%${busca}%`, `%${busca}%`); }
  if (ordenar === 'score') q += ' ORDER BY l.ai_score DESC, l.updated_at DESC';
  else if (ordenar === 'recente') q += ' ORDER BY l.created_at DESC';
  else q += ' ORDER BY l.updated_at DESC';
  res.json(db.prepare(q).all(...p));
});

app.get('/api/leads/:id', (req, res) => {
  const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!lead) return res.status(404).json({ error: 'Não encontrado' });
  lead.fluxos = db.prepare('SELECT * FROM fluxos_enviados WHERE lead_id=? ORDER BY enviado_em DESC').all(req.params.id);
  lead.anotacoes = db.prepare('SELECT * FROM anotacoes WHERE lead_id=? ORDER BY created_at DESC').all(req.params.id);
  res.json(lead);
});

app.post('/api/leads', (req, res) => {
  const { nome, telefone, email, carro_interesse, parcela_max, tem_troca, carro_troca, etiqueta, temperatura, estagio, origem, observacoes } = req.body;
  if (!nome || !telefone) return res.status(400).json({ error: 'Nome e telefone obrigatórios' });
  const telDigits = telefone.replace(/\D/g, '');
  const dup = db.prepare(`SELECT id FROM leads WHERE replace(replace(replace(telefone,'-',''),' ',''),'(','') LIKE ?`).get(`%${telDigits.slice(-8)}`);
  const r = db.prepare(`INSERT INTO leads (nome,telefone,email,carro_interesse,parcela_max,tem_troca,carro_troca,etiqueta,temperatura,estagio,origem,observacoes,duplicado) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(nome, telefone, email || null, carro_interesse || null, parcela_max || null, tem_troca ? 1 : 0, carro_troca || null, etiqueta || 'geral', temperatura || 'morno', estagio || 'novo', origem || 'Meta Ads', observacoes || null, dup ? 1 : 0);
  res.json({ id: r.lastInsertRowid, duplicado: !!dup, duplicado_id: dup?.id });
});

app.put('/api/leads/:id', (req, res) => {
  const { nome, telefone, email, carro_interesse, parcela_max, tem_troca, carro_troca, etiqueta, temperatura, estagio, origem, observacoes } = req.body;
  db.prepare(`UPDATE leads SET nome=?,telefone=?,email=?,carro_interesse=?,parcela_max=?,tem_troca=?,carro_troca=?,etiqueta=?,temperatura=?,estagio=?,origem=?,observacoes=?,updated_at=datetime('now','localtime') WHERE id=?`)
    .run(nome, telefone, email || null, carro_interesse || null, parcela_max || null, tem_troca ? 1 : 0, carro_troca || null, etiqueta || 'geral', temperatura || 'morno', estagio || 'novo', origem || 'Meta Ads', observacoes || null, req.params.id);
  res.json({ ok: true });
});

app.delete('/api/leads/:id', (req, res) => {
  db.prepare('DELETE FROM leads WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

app.post('/api/leads/:id/fluxo', (req, res) => {
  db.prepare('INSERT INTO fluxos_enviados (lead_id,fluxo_nome) VALUES (?,?)').run(req.params.id, req.body.fluxo_nome);
  db.prepare(`UPDATE leads SET updated_at=datetime('now','localtime') WHERE id=?`).run(req.params.id);
  res.json({ ok: true });
});

app.post('/api/leads/:id/anotacao', (req, res) => {
  db.prepare('INSERT INTO anotacoes (lead_id,conteudo) VALUES (?,?)').run(req.params.id, req.body.conteudo);
  db.prepare(`UPDATE leads SET updated_at=datetime('now','localtime') WHERE id=?`).run(req.params.id);
  res.json({ ok: true });
});

// ─── IMPORTAR ─────────────────────────────────────────────────────
// Importar texto (lista de números)
app.post('/api/leads/importar-texto', (req, res) => {
  const { dados, origem } = req.body;
  const linhas = dados.split('\n').map(l => l.trim()).filter(Boolean);
  let criados = 0, duplicados = 0, erros = 0;
  for (const linha of linhas) {
    try {
      const partes = linha.split(/[,;|\t]/);
      const nome = partes.length > 1 ? partes[0].trim() : 'Lead importado';
      const telefone = (partes.length > 1 ? partes[1] : partes[0]).trim().replace(/\D/g, '');
      if (!telefone || telefone.length < 8) { erros++; continue; }
      const dup = db.prepare(`SELECT id FROM leads WHERE replace(replace(telefone,'-',''),' ','') LIKE ?`).get(`%${telefone.slice(-8)}`);
      if (dup) { duplicados++; continue; }
      db.prepare(`INSERT INTO leads (nome,telefone,origem,etiqueta,temperatura,estagio) VALUES (?,?,?,?,?,?)`)
        .run(nome, telefone, origem || 'Importado', 'geral', 'morno', 'novo');
      criados++;
    } catch { erros++; }
  }
  res.json({ criados, duplicados, erros, total: linhas.length });
});

// Importar Excel/CSV
app.post('/api/leads/importar-excel', upload.single('arquivo'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Arquivo obrigatório' });
  try {
    const wb = XLSX.readFile(req.file.path);
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
    fs.unlinkSync(req.file.path);

    let criados = 0, duplicados = 0, erros = 0;
    const colMap = {
      nome: ['nome', 'name', 'cliente', 'contato'],
      telefone: ['telefone', 'celular', 'whatsapp', 'phone', 'tel', 'fone'],
      email: ['email', 'e-mail', 'mail'],
      carro: ['carro', 'veiculo', 'veículo', 'carro_interesse', 'interesse'],
      parcela: ['parcela', 'parcela_max', 'valor_parcela', 'parcela_maxima'],
      etiqueta: ['etiqueta', 'categoria', 'tag'],
      temperatura: ['temperatura', 'status', 'temp'],
      estagio: ['estagio', 'estágio', 'fase'],
      origem: ['origem', 'source', 'canal'],
      observacoes: ['observacoes', 'observações', 'obs', 'notas', 'notes'],
      troca: ['troca', 'tem_troca', 'possui_troca'],
      carro_troca: ['carro_troca', 'veiculo_troca', 'troca_carro']
    };

    function findCol(row, keys) {
      const rowKeys = Object.keys(row).map(k => k.toLowerCase().trim());
      for (const key of keys) {
        const idx = rowKeys.findIndex(k => k.includes(key));
        if (idx >= 0) return Object.values(row)[idx];
      }
      return '';
    }

    for (const row of rows) {
      try {
        const nome = String(findCol(row, colMap.nome) || '').trim() || 'Lead importado';
        const telRaw = String(findCol(row, colMap.telefone) || '').replace(/\D/g, '');
        if (!telRaw || telRaw.length < 8) { erros++; continue; }
        const dup = db.prepare(`SELECT id FROM leads WHERE replace(replace(telefone,'-',''),' ','') LIKE ?`).get(`%${telRaw.slice(-8)}`);
        if (dup) { duplicados++; continue; }
        const parcela = parseFloat(String(findCol(row, colMap.parcela)).replace(/[^0-9.]/g, '')) || null;
        const tem_troca = ['sim', 'yes', '1', 'true'].includes(String(findCol(row, colMap.troca)).toLowerCase());
        db.prepare(`INSERT INTO leads (nome,telefone,email,carro_interesse,parcela_max,tem_troca,carro_troca,etiqueta,temperatura,estagio,origem,observacoes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(nome, telRaw, String(findCol(row, colMap.email) || ''), String(findCol(row, colMap.carro) || ''), parcela, tem_troca ? 1 : 0, String(findCol(row, colMap.carro_troca) || ''), String(findCol(row, colMap.etiqueta) || 'geral'), String(findCol(row, colMap.temperatura) || 'morno'), String(findCol(row, colMap.estagio) || 'novo'), String(findCol(row, colMap.origem) || req.body.origem || 'Importado'), String(findCol(row, colMap.observacoes) || ''));
        criados++;
      } catch { erros++; }
    }
    res.json({ criados, duplicados, erros, total: rows.length });
  } catch (e) {
    res.status(400).json({ error: 'Erro ao ler arquivo: ' + e.message });
  }
});

// ─── EXPORTAR ─────────────────────────────────────────────────────
// Exportar números para Waspeed
app.get('/api/leads/exportar/numeros', (req, res) => {
  const { ids } = req.query;
  let leads;
  if (ids) {
    const list = ids.split(',').map(Number);
    leads = db.prepare(`SELECT nome,telefone FROM leads WHERE id IN (${list.map(() => '?').join(',')})`).all(...list);
  } else {
    leads = db.prepare('SELECT nome,telefone FROM leads').all();
  }
  const txt = leads.map(l => l.telefone.replace(/\D/g, '')).join('\n');
  res.setHeader('Content-Type', 'text/plain');
  res.send(txt);
});

// Exportar Excel completo
app.get('/api/leads/exportar/excel', (req, res) => {
  const { ids } = req.query;
  let leads;
  if (ids) {
    const list = ids.split(',').map(Number);
    leads = db.prepare(`SELECT l.*, (SELECT GROUP_CONCAT(fluxo_nome, ', ') FROM fluxos_enviados WHERE lead_id=l.id) as fluxos_hist FROM leads l WHERE l.id IN (${list.map(() => '?').join(',')})`).all(...list);
  } else {
    leads = db.prepare(`SELECT l.*, (SELECT GROUP_CONCAT(fluxo_nome, ', ') FROM fluxos_enviados WHERE lead_id=l.id) as fluxos_hist FROM leads l ORDER BY l.updated_at DESC`).all();
  }

  const wb = XLSX.utils.book_new();
  const estagioLabel = { novo: 'Novo', interessado: 'Interessado', pediu_proposta: 'Pediu proposta', em_negociacao: 'Em negociação', sumiu: 'Sumiu', fechado: 'Fechado' };
  const data = leads.map(l => ({
    'Nome': l.nome,
    'Telefone': l.telefone,
    'Email': l.email || '',
    'Carro de Interesse': l.carro_interesse || '',
    'Parcela Máxima (R$)': l.parcela_max || '',
    'Tem Troca': l.tem_troca ? 'Sim' : 'Não',
    'Carro de Troca': l.carro_troca || '',
    'Etiqueta': l.etiqueta || '',
    'Temperatura': l.temperatura || '',
    'Estágio': estagioLabel[l.estagio] || l.estagio || '',
    'Origem': l.origem || '',
    'Score IA': l.ai_score || 0,
    'Insight IA': l.ai_insight || '',
    'Sugestão IA': l.ai_sugestao || '',
    'Fluxos Enviados': l.fluxos_hist || '',
    'Observações': l.observacoes || '',
    'Cadastrado em': l.created_at || '',
    'Atualizado em': l.updated_at || '',
  }));

  const ws = XLSX.utils.json_to_sheet(data);
  // Ajusta largura das colunas
  ws['!cols'] = [
    { wch: 25 }, { wch: 15 }, { wch: 25 }, { wch: 20 }, { wch: 18 },
    { wch: 12 }, { wch: 18 }, { wch: 12 }, { wch: 12 }, { wch: 18 },
    { wch: 15 }, { wch: 10 }, { wch: 40 }, { wch: 40 }, { wch: 30 },
    { wch: 30 }, { wch: 20 }, { wch: 20 }
  ];
  XLSX.utils.book_append_sheet(wb, ws, 'Leads');

  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const filename = `leads_${new Date().toISOString().split('T')[0]}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buf);
});

// Template Excel para importação
app.get('/api/leads/template/excel', (req, res) => {
  const wb = XLSX.utils.book_new();
  const template = [{
    'nome': 'João Silva', 'telefone': '48999998888', 'email': 'joao@email.com',
    'carro_interesse': 'Ka 2020', 'parcela_max': 700, 'tem_troca': 'sim',
    'carro_troca': 'Gol 2018', 'etiqueta': 'Ka', 'temperatura': 'quente',
    'estagio': 'interessado', 'origem': 'Meta Ads', 'observacoes': 'Quer financiar 80%'
  }];
  const ws = XLSX.utils.json_to_sheet(template);
  ws['!cols'] = Array(12).fill({ wch: 18 });
  XLSX.utils.book_append_sheet(wb, ws, 'Leads');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="template_importacao.xlsx"');
  res.send(buf);
});

// ─── FLUXOS ───────────────────────────────────────────────────────
app.get('/api/fluxos', (req, res) => res.json(db.prepare('SELECT * FROM fluxos WHERE ativo=1 ORDER BY id').all()));
app.post('/api/fluxos', (req, res) => {
  const r = db.prepare('INSERT INTO fluxos (nome,descricao,etiqueta) VALUES (?,?,?)').run(req.body.nome, req.body.descricao || null, req.body.etiqueta || null);
  res.json({ id: r.lastInsertRowid });
});
app.put('/api/fluxos/:id', (req, res) => {
  db.prepare('UPDATE fluxos SET nome=?,descricao=?,etiqueta=? WHERE id=?').run(req.body.nome, req.body.descricao || null, req.body.etiqueta || null, req.params.id);
  res.json({ ok: true });
});
app.delete('/api/fluxos/:id', (req, res) => {
  db.prepare('UPDATE fluxos SET ativo=0 WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// ─── VEÍCULOS ─────────────────────────────────────────────────────
app.get('/api/veiculos', (req, res) => res.json(db.prepare('SELECT * FROM veiculos ORDER BY created_at DESC').all()));
app.post('/api/veiculos', (req, res) => {
  const { marca, modelo, ano, versao, cor, km, preco, parcela_estimada, status, descricao } = req.body;
  const r = db.prepare('INSERT INTO veiculos (marca,modelo,ano,versao,cor,km,preco,parcela_estimada,status,descricao) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(marca, modelo, ano || null, versao || null, cor || null, km || 0, preco || null, parcela_estimada || null, status || 'disponivel', descricao || null);
  const matches = db.prepare(`SELECT * FROM leads WHERE (LOWER(carro_interesse) LIKE ? OR LOWER(etiqueta)=LOWER(?)) AND estagio NOT IN ('fechado','perdido') AND (parcela_max IS NULL OR parcela_max >= ?) ORDER BY ai_score DESC`)
    .all(`%${modelo.toLowerCase()}%`, modelo, parcela_estimada || 0);
  res.json({ id: r.lastInsertRowid, matches: matches.length, leads_match: matches });
});
app.put('/api/veiculos/:id', (req, res) => {
  const { marca, modelo, ano, versao, cor, km, preco, parcela_estimada, status, descricao } = req.body;
  db.prepare('UPDATE veiculos SET marca=?,modelo=?,ano=?,versao=?,cor=?,km=?,preco=?,parcela_estimada=?,status=?,descricao=? WHERE id=?')
    .run(marca, modelo, ano, versao, cor, km, preco, parcela_estimada, status, descricao, req.params.id);
  res.json({ ok: true });
});
app.delete('/api/veiculos/:id', (req, res) => {
  db.prepare('DELETE FROM veiculos WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});
app.get('/api/veiculos/:id/match', (req, res) => {
  const v = db.prepare('SELECT * FROM veiculos WHERE id=?').get(req.params.id);
  if (!v) return res.status(404).json({ error: 'Não encontrado' });
  const matches = db.prepare(`SELECT * FROM leads WHERE (LOWER(carro_interesse) LIKE ? OR LOWER(etiqueta)=LOWER(?)) AND estagio NOT IN ('fechado','perdido') AND (parcela_max IS NULL OR parcela_max >= ?) ORDER BY ai_score DESC`)
    .all(`%${v.modelo.toLowerCase()}%`, v.modelo, v.parcela_estimada || 0);
  res.json({ veiculo: v, matches });
});

// Exportar veículos Excel
app.get('/api/veiculos/exportar/excel', (req, res) => {
  const veiculos = db.prepare('SELECT * FROM veiculos ORDER BY created_at DESC').all();
  const wb = XLSX.utils.book_new();
  const data = veiculos.map(v => ({
    'Marca': v.marca, 'Modelo': v.modelo, 'Ano': v.ano || '', 'Versão': v.versao || '',
    'Cor': v.cor || '', 'KM': v.km || 0, 'Preço R$': v.preco || '',
    'Parcela Estimada R$': v.parcela_estimada || '', 'Status': v.status,
    'Descrição': v.descricao || '', 'Cadastrado em': v.created_at || ''
  }));
  const ws = XLSX.utils.json_to_sheet(data);
  ws['!cols'] = Array(11).fill({ wch: 18 });
  XLSX.utils.book_append_sheet(wb, ws, 'Estoque');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="estoque_${new Date().toISOString().split('T')[0]}.xlsx"`);
  res.send(buf);
});

// Template Excel veículos
app.get('/api/veiculos/template/excel', (req, res) => {
  const wb = XLSX.utils.book_new();
  const template = [{ marca: 'Ford', modelo: 'Ka', ano: '2020', versao: 'SE', cor: 'Branco', km: 45000, preco: 58000, parcela_estimada: 720, status: 'disponivel', descricao: 'Único dono, revisado' }];
  const ws = XLSX.utils.json_to_sheet(template);
  ws['!cols'] = Array(10).fill({ wch: 18 });
  XLSX.utils.book_append_sheet(wb, ws, 'Estoque');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="template_estoque.xlsx"');
  res.send(buf);
});

// Importar veículos Excel
app.post('/api/veiculos/importar-excel', upload.single('arquivo'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Arquivo obrigatório' });
  try {
    const wb = XLSX.readFile(req.file.path);
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
    fs.unlinkSync(req.file.path);
    let criados = 0, erros = 0, duplicados = 0;
    const colMap = {
      marca: ['marca', 'brand'], modelo: ['modelo', 'model'],
      ano: ['ano', 'year'], versao: ['versao', 'versão', 'version'],
      cor: ['cor', 'color'], km: ['km', 'quilometragem'],
      preco: ['preco', 'preço', 'price', 'valor'],
      parcela: ['parcela_estimada', 'parcela', 'mensalidade'],
      status: ['status', 'situacao', 'situação'],
      descricao: ['descricao', 'descrição', 'description', 'obs']
    };
    function findCol(row, keys) {
      const rowKeys = Object.keys(row).map(k => k.toLowerCase().trim());
      for (const key of keys) {
        const idx = rowKeys.findIndex(k => k.includes(key));
        if (idx >= 0) return Object.values(row)[idx];
      }
      return '';
    }
    for (const row of rows) {
      try {
        const marca = String(findCol(row, colMap.marca) || '').trim();
        const modelo = String(findCol(row, colMap.modelo) || '').trim();
        if (!marca || !modelo) { erros++; continue; }
        // Verifica duplicado por marca+modelo+ano
        const ano = String(findCol(row, colMap.ano) || '').trim();
        const dup = db.prepare('SELECT id FROM veiculos WHERE LOWER(marca)=LOWER(?) AND LOWER(modelo)=LOWER(?) AND (ano=? OR ano IS NULL)').get(marca, modelo, ano);
        if (dup) { duplicados++; continue; }
        const km = parseInt(String(findCol(row, colMap.km)).replace(/\D/g, '')) || 0;
        const preco = parseFloat(String(findCol(row, colMap.preco)).replace(/[^0-9.]/g, '')) || null;
        const parcela = parseFloat(String(findCol(row, colMap.parcela)).replace(/[^0-9.]/g, '')) || null;
        const status = String(findCol(row, colMap.status) || 'disponivel').toLowerCase().trim();
        db.prepare('INSERT INTO veiculos (marca,modelo,ano,versao,cor,km,preco,parcela_estimada,status,descricao) VALUES (?,?,?,?,?,?,?,?,?,?)')
          .run(marca, modelo, ano || null, String(findCol(row, colMap.versao)||''), String(findCol(row, colMap.cor)||''), km, preco, parcela, ['disponivel','reservado','vendido'].includes(status)?status:'disponivel', String(findCol(row, colMap.descricao)||''));
        criados++;
      } catch { erros++; }
    }
    res.json({ criados, duplicados, erros, total: rows.length });
  } catch (e) {
    res.status(400).json({ error: 'Erro ao ler arquivo: ' + e.message });
  }
});

// ─── DASHBOARD ────────────────────────────────────────────────────
app.get('/api/dashboard', (req, res) => {
  const total = db.prepare('SELECT COUNT(*) as n FROM leads').get().n || 0;
  const quentes = db.prepare(`SELECT COUNT(*) as n FROM leads WHERE temperatura='quente'`).get().n || 0;
  const frios = db.prepare(`SELECT COUNT(*) as n FROM leads WHERE temperatura='frio'`).get().n || 0;
  const followup = db.prepare(`SELECT COUNT(*) as n FROM leads WHERE updated_at < datetime('now','-2 days','localtime') AND estagio NOT IN ('fechado','perdido')`).get().n || 0;
  const fechados = db.prepare(`SELECT COUNT(*) as n FROM leads WHERE estagio='fechado'`).get().n || 0;
  const semana = db.prepare(`SELECT COUNT(*) as n FROM leads WHERE created_at >= datetime('now','-7 days','localtime')`).get().n || 0;
  const por_etiqueta = db.prepare('SELECT etiqueta, COUNT(*) as total FROM leads GROUP BY etiqueta ORDER BY total DESC').all();
  const por_estagio = db.prepare('SELECT estagio, COUNT(*) as total FROM leads GROUP BY estagio ORDER BY total DESC').all();
  const por_origem = db.prepare('SELECT origem, COUNT(*) as total FROM leads GROUP BY origem ORDER BY total DESC').all();
  const leads_followup = db.prepare(`SELECT * FROM leads WHERE updated_at < datetime('now','-2 days','localtime') AND estagio NOT IN ('fechado','perdido') ORDER BY ai_score DESC, updated_at ASC LIMIT 20`).all();
  const veiculos_disponiveis = db.prepare(`SELECT COUNT(*) as n FROM veiculos WHERE status='disponivel'`).get().n || 0;
  const taxa_conversao = total > 0 ? ((fechados / total) * 100).toFixed(1) : '0.0';
  res.json({ total, quentes, frios, followup, fechados, semana, taxa_conversao, por_etiqueta, por_estagio, por_origem, leads_followup, veiculos_disponiveis });
});

// Relatório semanal
app.get('/api/relatorio/semanal', (req, res) => {
  res.json({
    leads_semana: db.prepare(`SELECT COUNT(*) as n FROM leads WHERE created_at >= datetime('now','-7 days','localtime')`).get().n || 0,
    quentes_semana: db.prepare(`SELECT COUNT(*) as n FROM leads WHERE created_at >= datetime('now','-7 days','localtime') AND temperatura='quente'`).get().n || 0,
    fechados_semana: db.prepare(`SELECT COUNT(*) as n FROM leads WHERE created_at >= datetime('now','-7 days','localtime') AND estagio='fechado'`).get().n || 0,
    fluxos_semana: db.prepare(`SELECT COUNT(*) as n FROM fluxos_enviados WHERE enviado_em >= datetime('now','-7 days','localtime')`).get().n || 0,
    melhor_etiqueta: db.prepare(`SELECT etiqueta, COUNT(*) as total FROM leads WHERE created_at >= datetime('now','-7 days','localtime') GROUP BY etiqueta ORDER BY total DESC LIMIT 1`).get() || null,
  });
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'frontend', 'index.html')));

app.listen(PORT, () => {
  console.log(`🚗 CRM Autos Pro v2 rodando na porta ${PORT}`);
  const hoje = new Date().toISOString().split('T')[0];
  const relHoje = db.prepare(`SELECT id FROM ai_relatorios WHERE created_at LIKE ? AND tipo='diario'`).get(`${hoje}%`);
  if (!relHoje && ANTHROPIC_KEY) setTimeout(gerarRelatorioDiario, 8000);
});

// ─── ATIVIDADES / HISTÓRICO ───────────────────────────────────────
// (já usa tabela anotacoes — adiciona tipo)

// ─── CONFIGURAÇÕES ────────────────────────────────────────────────
const configPath = path.join(__dirname, 'config.json');
function getConfig() {
  try { return JSON.parse(fs.readFileSync(configPath, 'utf8')); } 
  catch { return { sheets_url: '', sheets_nome_col: 'nome', sheets_tel_col: 'telefone' }; }
}
function saveConfig(c) { fs.writeFileSync(configPath, JSON.stringify(c, null, 2)); }

app.get('/api/config', (req, res) => res.json(getConfig()));
app.post('/api/config', (req, res) => { saveConfig(req.body); res.json({ ok: true }); });

// ─── GOOGLE SHEETS SYNC ───────────────────────────────────────────
app.post('/api/sheets/sync', async (req, res) => {
  const cfg = getConfig();
  if (!cfg.sheets_url) return res.status(400).json({ error: 'URL do Google Sheets não configurada. Vá em Configurações.' });

  // Extrai o ID da planilha da URL
  const match = cfg.sheets_url.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (!match) return res.status(400).json({ error: 'URL inválida. Use a URL de compartilhamento da planilha.' });
  const sheetId = match[1];
  const tabName = cfg.sheets_tab || 'Sheet1';

  try {
    // Puxa CSV público da planilha
    const csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(tabName)}`;
    const r = await axios.get(csvUrl, { timeout: 15000, responseType: 'text' });
    const linhas = r.data.split('\n').map(l => l.replace(/"/g, '').trim()).filter(Boolean);
    if (linhas.length < 2) return res.status(400).json({ error: 'Planilha vazia ou sem dados' });

    // Cabeçalho
    const header = linhas[0].split(',').map(h => h.toLowerCase().trim());
    const findIdx = (keys) => {
      for (const k of keys) {
        const i = header.findIndex(h => h.includes(k));
        if (i >= 0) return i;
      }
      return -1;
    };
    const iNome = findIdx(['nome', 'name', 'cliente', 'contato']);
    const iTel = findIdx(['telefone', 'celular', 'whatsapp', 'fone', 'phone']);
    const iEmail = findIdx(['email', 'e-mail']);
    const iCarro = findIdx(['carro', 'veiculo', 'interesse']);
    const iParcela = findIdx(['parcela', 'valor']);
    const iOrig = findIdx(['origem', 'source', 'canal']);
    const iObs = findIdx(['obs', 'observa']);

    if (iTel < 0) return res.status(400).json({ error: 'Coluna de telefone não encontrada. Use o cabeçalho: telefone, celular ou whatsapp' });

    let criados = 0, duplicados = 0, erros = 0;
    for (let i = 1; i < linhas.length; i++) {
      try {
        const cols = linhas[i].split(',');
        const tel = cols[iTel]?.replace(/\D/g, '') || '';
        if (!tel || tel.length < 8) { erros++; continue; }
        const dup = db.prepare(`SELECT id FROM leads WHERE replace(replace(telefone,'-',''),' ','') LIKE ?`).get(`%${tel.slice(-8)}`);
        if (dup) { duplicados++; continue; }
        const nome = cols[iNome]?.trim() || 'Lead do Sheets';
        db.prepare(`INSERT INTO leads (nome,telefone,email,carro_interesse,parcela_max,origem,observacoes,etiqueta,temperatura,estagio) VALUES (?,?,?,?,?,?,?,?,?,?)`)
          .run(nome, tel, iEmail>=0?cols[iEmail]?.trim()||'':'', iCarro>=0?cols[iCarro]?.trim()||'':'', iParcela>=0?parseFloat(cols[iParcela]?.replace(/\D/g,''))||null:null, iOrig>=0?cols[iOrig]?.trim()||'Google Sheets':'Google Sheets', iObs>=0?cols[iObs]?.trim()||'':'', 'geral', 'morno', 'novo');
        criados++;
      } catch { erros++; }
    }
    res.json({ criados, duplicados, erros, total: linhas.length - 1 });
  } catch (e) {
    res.status(500).json({ error: 'Erro ao acessar planilha. Verifique se ela está pública (compartilhar → qualquer pessoa com o link).' });
  }
});

// ─── IA: ATUALIZAR LEAD COM CONVERSA ─────────────────────────────
app.post('/api/ia/atualizar-lead/:id', async (req, res) => {
  const { conversa } = req.body;
  const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!lead) return res.status(404).json({ error: 'Lead não encontrado' });
  if (!conversa) return res.status(400).json({ error: 'Conversa obrigatória' });

  const prompt = `Você é especialista em vendas de carros. Analise esta conversa e extraia informações atualizadas do lead. Retorne APENAS JSON puro sem markdown:

DADOS ATUAIS DO LEAD:
Nome: ${lead.nome} | Carro: ${lead.carro_interesse||'?'} | Parcela: ${lead.parcela_max||'?'} | Temperatura: ${lead.temperatura} | Estágio: ${lead.estagio}

NOVA CONVERSA:
${conversa}

{"carro_interesse":"atualizado ou manter atual","parcela_max":numero_ou_null,"tem_troca":true_ou_false,"carro_troca":"ou null","etiqueta":"Ka/Cruze/HB20/Onix/Toro/geral","temperatura":"quente/morno/frio","estagio":"novo/interessado/pediu_proposta/em_negociacao/sumiu","resumo":"o que mudou em 1 frase","proximo_passo":"acao concreta agora","fluxo_sugerido":"fluxo recomendado"}`;

  const txt = await claudeAI(prompt, 400);
  if (!txt) return res.status(500).json({ error: 'IA indisponível' });
  try {
    const data = JSON.parse(txt.replace(/```json|```/g, '').trim());
    // Atualiza o lead
    db.prepare(`UPDATE leads SET carro_interesse=COALESCE(?,carro_interesse), parcela_max=COALESCE(?,parcela_max), tem_troca=?, carro_troca=COALESCE(?,carro_troca), etiqueta=?, temperatura=?, estagio=?, updated_at=datetime('now','localtime') WHERE id=?`)
      .run(data.carro_interesse||null, data.parcela_max||null, data.tem_troca?1:0, data.carro_troca||null, data.etiqueta||lead.etiqueta, data.temperatura||lead.temperatura, data.estagio||lead.estagio, lead.id);
    // Registra no histórico como anotação
    db.prepare('INSERT INTO anotacoes (lead_id, conteudo) VALUES (?,?)').run(lead.id, `📱 Conversa analisada pela IA: ${data.resumo}`);
    res.json({ ...data, ok: true });
  } catch { res.status(500).json({ error: 'Erro ao processar resposta da IA' }); }
});

// ─── LEAD: PRÓXIMO CONTATO ────────────────────────────────────────
// Campo proximo_contato adicionado via migration
try {
  db.prepare('ALTER TABLE leads ADD COLUMN proximo_contato TEXT').run();
} catch {} // Ignora se já existe

app.put('/api/leads/:id/proximo-contato', (req, res) => {
  db.prepare(`UPDATE leads SET proximo_contato=?, updated_at=datetime('now','localtime') WHERE id=?`).run(req.body.data || null, req.params.id);
  res.json({ ok: true });
});

// ─── LEAD: NOTA RÁPIDA ────────────────────────────────────────────
app.post('/api/leads/:id/nota', (req, res) => {
  const { conteudo } = req.body;
  if (!conteudo) return res.status(400).json({ error: 'Conteúdo obrigatório' });
  db.prepare('INSERT INTO anotacoes (lead_id, conteudo) VALUES (?,?)').run(req.params.id, conteudo);
  db.prepare(`UPDATE leads SET updated_at=datetime('now','localtime') WHERE id=?`).run(req.params.id);
  res.json({ ok: true });
});

// ─── LEAD: DUPLICAR ───────────────────────────────────────────────
app.post('/api/leads/:id/duplicar', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'Não encontrado' });
  const r = db.prepare(`INSERT INTO leads (nome,telefone,email,carro_interesse,parcela_max,tem_troca,carro_troca,etiqueta,temperatura,estagio,origem,observacoes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(`${l.nome} (cópia)`, l.telefone, l.email, l.carro_interesse, l.parcela_max, l.tem_troca, l.carro_troca, l.etiqueta, 'morno', 'novo', l.origem, l.observacoes);
  res.json({ id: r.lastInsertRowid });
});

// Dashboard atualizado com leads sem score e leads com próximo contato hoje
app.get('/api/dashboard/extra', (req, res) => {
  const hoje = new Date().toISOString().split('T')[0];
  res.json({
    sem_score: db.prepare(`SELECT COUNT(*) as n FROM leads WHERE ai_score=0 AND estagio NOT IN ('fechado','perdido')`).get().n || 0,
    contato_hoje: db.prepare(`SELECT * FROM leads WHERE proximo_contato=? ORDER BY nome`).all(hoje),
    por_origem_conv: db.prepare(`SELECT origem, COUNT(*) as total, SUM(CASE WHEN estagio='fechado' THEN 1 ELSE 0 END) as fechados FROM leads GROUP BY origem ORDER BY total DESC`).all(),
  });
});
