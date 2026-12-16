/*!
 * pdf-local.js — 미니툴 「정산서·카드명세서 PDF → 엑셀」 로컬 변환 엔진 v1.0
 * ---------------------------------------------------------------
 * · 외부 라이브러리 없이 순수 JavaScript로 PDF 텍스트 스트림을 풀고(자체 DEFLATE),
 *   컨텐츠 스트림(BT/Tj/TJ/Td/Tm …)과 ToUnicode CMap을 해석해 글자와 좌표를 뽑습니다.
 * · 뽑은 좌표로 표(열)를 재구성하고 날짜·가맹점·금액을 자동 인식합니다.
 * · CSV(UTF-8 BOM)와 실제 .xlsx(ZIP 직접 생성) 바이트를 만듭니다.
 * · 네트워크 요청은 전혀 하지 않습니다. 모든 계산은 이 파일 안에서 끝납니다.
 *
 * 전역: root.LocalPDF = { extractText, buildTable, parsePastedText, toCsv, buildXlsx, ... }
 */
(function (root) {
  'use strict';

  /* ==========================================================
   * 0. 바이트 유틸
   * ========================================================== */
  var CHUNK = 4096;

  function bytesToLatin1(u8) {
    var parts = [], n = u8.length, i = 0;
    for (; i < n; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + CHUNK, n))));
    }
    return parts.join('');
  }

  function latin1ToBytes(s) {
    var n = s.length, u8 = new Uint8Array(n), i = 0;
    for (; i < n; i++) u8[i] = s.charCodeAt(i) & 255;
    return u8;
  }

  function hexToBytes(hex) {
    var clean = hex.replace(/[^0-9a-fA-F]/g, '');
    if (clean.length & 1) clean += '0';
    var n = clean.length >> 1, u8 = new Uint8Array(n), i = 0;
    for (; i < n; i++) u8[i] = parseInt(clean.substr(i * 2, 2), 16);
    return u8;
  }

  /* UTF-16BE 바이트(hex) → 자바스크립트 문자열 */
  function utf16beHexToString(hex) {
    var clean = hex.replace(/[^0-9a-fA-F]/g, '');
    if (clean.length & 3) clean += '0';
    var out = '', i = 0;
    for (; i < clean.length; i += 4) {
      out += String.fromCharCode(parseInt(clean.substr(i, 4), 16));
    }
    return out;
  }

  /* ==========================================================
   * 1. DEFLATE(zlib) 해제 — puff 알고리즘 기반, 순수 JS
   * ========================================================== */
  var LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  var LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  var DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  var DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  var CLORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

  function BitReader(u8, start, end) {
    this.d = u8;
    this.p = start || 0;
    this.end = end === undefined ? u8.length : end;
    this.buf = 0;
    this.cnt = 0;
  }
  BitReader.prototype.bits = function (need) {
    var val = this.buf, cnt = this.cnt;
    while (cnt < need) {
      if (this.p >= this.end) throw new Error('inflate: 데이터가 예상보다 일찍 끝났습니다');
      val |= this.d[this.p++] << cnt;
      cnt += 8;
    }
    this.buf = val >>> need;
    this.cnt = cnt - need;
    return val & ((1 << need) - 1);
  };

  function buildHuff(lengths) {
    var count = new Array(16), offs = new Array(16), symbol = new Array(lengths.length), i;
    for (i = 0; i < 16; i++) { count[i] = 0; offs[i] = 0; }
    for (i = 0; i < lengths.length; i++) count[lengths[i]]++;
    count[0] = 0;
    var sum = 0;
    for (i = 1; i < 16; i++) { offs[i] = sum; sum += count[i]; }
    for (i = 0; i < lengths.length; i++) {
      if (lengths[i]) symbol[offs[lengths[i]]++] = i;
    }
    return { count: count, symbol: symbol };
  }

  function huffDecode(br, huff) {
    var code = 0, first = 0, index = 0, len = 1;
    for (; len <= 15; len++) {
      code |= br.bits(1);
      var count = huff.count[len];
      if (count && code - first < count) return huff.symbol[index + (code - first)];
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error('inflate: 허프만 코드 오류');
  }

  var FIXED_LIT = (function () {
    var l = [], i = 0;
    for (; i < 144; i++) l.push(8);
    for (; i < 256; i++) l.push(9);
    for (; i < 280; i++) l.push(7);
    for (; i < 288; i++) l.push(8);
    return buildHuff(l);
  })();
  var FIXED_DIST = (function () {
    var l = [], i = 0;
    for (; i < 32; i++) l.push(5);
    return buildHuff(l);
  })();

  function readDynamic(br) {
    var hlit = br.bits(5) + 257;
    var hdist = br.bits(5) + 1;
    var hclen = br.bits(4) + 4;
    var clens = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], i;
    for (i = 0; i < hclen; i++) clens[CLORDER[i]] = br.bits(3);
    var clh = buildHuff(clens);
    var lens = [], total = hlit + hdist;
    while (lens.length < total) {
      var sym = huffDecode(br, clh);
      if (sym < 16) lens.push(sym);
      else if (sym === 16) {
        var prev = lens[lens.length - 1], rep = 3 + br.bits(2);
        while (rep--) lens.push(prev);
      } else if (sym === 17) {
        var r17 = 3 + br.bits(3);
        while (r17--) lens.push(0);
      } else {
        var r18 = 11 + br.bits(7);
        while (r18--) lens.push(0);
      }
    }
    return {
      lit: buildHuff(lens.slice(0, hlit)),
      dist: buildHuff(lens.slice(hlit))
    };
  }

  function inflateRaw(u8, start, end) {
    var br = new BitReader(u8, start, end);
    var out = new Uint8Array(Math.max(4096, ((end === undefined ? u8.length : end) - (start || 0)) * 4 + 1024));
    var op = 0, final = 0, i, k;

    function ensure(n) {
      if (op + n <= out.length) return;
      var cap = out.length;
      while (cap < op + n) cap = cap * 2;
      var nb = new Uint8Array(cap);
      nb.set(out.subarray(0, op));
      out = nb;
    }

    while (!final) {
      final = br.bits(1);
      var type = br.bits(2);
      if (type === 0) {
        br.buf = 0; br.cnt = 0;                  /* 바이트 경계로 정렬 */
        var len = br.bits(16), nlen = br.bits(16);
        if ((len ^ 0xffff) !== nlen) throw new Error('inflate: 저장 블록 길이 오류');
        ensure(len);
        for (i = 0; i < len; i++) out[op++] = br.bits(8);
      } else if (type === 1 || type === 2) {
        var lit, dist;
        if (type === 1) { lit = FIXED_LIT; dist = FIXED_DIST; }
        else { var dyn = readDynamic(br); lit = dyn.lit; dist = dyn.dist; }
        for (;;) {
          var sym = huffDecode(br, lit);
          if (sym < 256) { ensure(1); out[op++] = sym; continue; }
          if (sym === 256) break;
          sym -= 257;
          if (sym >= 29) throw new Error('inflate: 길이 코드 오류');
          var l = LBASE[sym] + br.bits(LEXT[sym]);
          var ds = huffDecode(br, dist);
          if (ds >= 30) throw new Error('inflate: 거리 코드 오류');
          var dd = DBASE[ds] + br.bits(DEXT[ds]);
          if (dd > op) throw new Error('inflate: 거리가 너무 멉니다');
          ensure(l);
          var from = op - dd;
          for (k = 0; k < l; k++) out[op++] = out[from + k];
        }
      } else {
        throw new Error('inflate: 알 수 없는 블록 형식');
      }
    }
    return out.length === op ? out : out.subarray(0, op);
  }

  /* zlib 헤더(2바이트)가 붙은 경우와 순수 deflate 둘 다 시도 */
  function flateDecode(u8) {
    var first = null, err = null;
    try { first = inflateRaw(u8, 2); } catch (e) { err = e; }
    if (first && first.length) return first;
    try { return inflateRaw(u8, 0); } catch (e2) { err = err || e2; }
    if (first) return first;
    throw err || new Error('inflate 실패');
  }

  /* ASCIIHexDecode */
  function asciiHexDecode(u8) {
    var s = bytesToLatin1(u8);
    s = s.split('>')[0];
    return hexToBytes(s);
  }

  /* ASCII85Decode */
  function ascii85Decode(u8) {
    var s = bytesToLatin1(u8).replace(/\s+/g, '');
    if (s.indexOf('<~') === 0) s = s.slice(2);
    var end = s.indexOf('~>');
    if (end >= 0) s = s.slice(0, end);
    var out = [], i = 0, n = s.length;
    while (i < n) {
      if (s[i] === 'z') { out.push(0, 0, 0, 0); i++; continue; }
      var group = [], j = 0;
      for (; j < 5 && i < n; j++, i++) group.push(s.charCodeAt(i) - 33);
      var pad = 5 - group.length;
      while (group.length < 5) group.push(84);
      var val = 0;
      for (j = 0; j < 5; j++) val = val * 85 + group[j];
      var bytes = [(val >>> 24) & 255, (val >>> 16) & 255, (val >>> 8) & 255, val & 255];
      for (j = 0; j < 4 - pad; j++) out.push(bytes[j]);
    }
    return new Uint8Array(out);
  }

  /* ==========================================================
   * 2. PDF 오브젝트 파서
   * ========================================================== */
  var WSRE = /[\s\0]/;

  function isDelim(c) {
    return c === '(' || c === ')' || c === '<' || c === '>' || c === '[' || c === ']' ||
      c === '{' || c === '}' || c === '/' || c === '%';
  }

  function Tok(t, v) { return { t: t, v: v }; }

  function PdfParser(s, p) {
    this.s = s;
    this.p = p || 0;
  }

  PdfParser.prototype.skipWS = function () {
    var s = this.s, n = s.length, c;
    while (this.p < n) {
      c = s.charCodeAt(this.p);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 0) this.p++;
      else if (c === 37) {
        while (this.p < n) {
          c = s.charCodeAt(this.p);
          if (c === 10 || c === 13) break;
          this.p++;
        }
      } else break;
    }
  };

  PdfParser.prototype.next = function () {
    this.skipWS();
    var s = this.s, n = s.length, p = this.p;
    if (p >= n) return null;
    var c = s.charAt(p);

    if (c === '/') {
      var start = ++this.p, out = '';
      while (this.p < n) {
        var ch = s.charAt(this.p);
        if (WSRE.test(ch) || isDelim(ch)) break;
        if (ch === '#') {
          out += String.fromCharCode(parseInt(s.substr(this.p + 1, 2), 16) || 32);
          this.p += 3;
        } else { out += ch; this.p++; }
      }
      if (!out) out = s.slice(start, this.p);
      return Tok('name', out);
    }
    if (c === '(') return this.readLiteralString();
    if (c === '<') {
      if (s.charAt(p + 1) === '<') return this.readDict();
      return this.readHexString();
    }
    if (c === '[') {
      this.p++;
      var arr = [];
      for (;;) {
        this.skipWS();
        if (this.p >= n) break;
        if (s.charAt(this.p) === ']') { this.p++; break; }
        var it = this.next();
        if (!it) break;
        arr.push(it);
      }
      return Tok('arr', arr);
    }
    if (c === ']' || c === '>' || c === ')' || c === '}' || c === '{') { this.p++; return Tok('delim', c); }
    if (c === '+' || c === '-' || c === '.' || (c >= '0' && c <= '9')) {
      var sm = /^[+-]?\d*\.?\d*(?:[eE][+-]?\d+)?/.exec(s.slice(p, p + 40));
      var raw = sm ? sm[0] : c;
      var num = parseFloat(raw);
      if (!isFinite(num)) num = 0;
      this.p += raw.length;
      /* "12 0 R" 참조 검사 */
      var save = this.p;
      this.skipWS();
      var gen = /^(\d+)\s+R(?![A-Za-z])/.exec(s.slice(this.p, this.p + 24));
      if (gen && /^\d+$/.test(raw)) {
        this.p += gen[0].length;
        return Tok('ref', [num, parseInt(gen[1], 10)]);
      }
      this.p = save;
      return Tok('num', num);
    }
    /* 키워드 */
    var kwStart = p;
    while (this.p < n) {
      var kc = s.charAt(this.p);
      if (WSRE.test(kc) || isDelim(kc)) break;
      this.p++;
    }
    var kw = s.slice(kwStart, this.p);
    if (kw === 'true') return Tok('bool', true);
    if (kw === 'false') return Tok('bool', false);
    if (kw === 'null') return Tok('null', null);
    return Tok('kw', kw);
  };

  PdfParser.prototype.readLiteralString = function () {
    var s = this.s, n = s.length, out = '', depth = 0;
    this.p++; /* ( */
    while (this.p < n) {
      var ch = s.charAt(this.p++);
      if (ch === '\\') {
        var e = s.charAt(this.p++);
        if (e === 'n') out += '\n';
        else if (e === 'r') out += '\r';
        else if (e === 't') out += '\t';
        else if (e === 'b') out += '\b';
        else if (e === 'f') out += '\f';
        else if (e === '\n') { /* 줄 이음 */ }
        else if (e === '\r') { if (s.charAt(this.p) === '\n') this.p++; }
        else if (e >= '0' && e <= '7') {
          var oct = e;
          while (oct.length < 3) {
            var oc = s.charAt(this.p);
            if (oc >= '0' && oc <= '7') { oct += oc; this.p++; } else break;
          }
          out += String.fromCharCode(parseInt(oct, 8) & 255);
        } else out += e;
        continue;
      }
      if (ch === '(') { depth++; out += ch; continue; }
      if (ch === ')') {
        if (depth === 0) break;
        depth--; out += ch; continue;
      }
      out += ch;
    }
    return Tok('str', out);
  };

  PdfParser.prototype.readHexString = function () {
    var s = this.s, end = s.indexOf('>', this.p);
    if (end < 0) end = s.length;
    var hex = s.slice(this.p + 1, end);
    this.p = end + 1;
    return Tok('str', bytesToLatin1(hexToBytes(hex)));
  };

  PdfParser.prototype.readDict = function () {
    var s = this.s, n = s.length;
    this.p += 2;
    var dict = {};
    for (;;) {
      this.skipWS();
      if (this.p >= n) break;
      if (s.charAt(this.p) === '>' && s.charAt(this.p + 1) === '>') { this.p += 2; break; }
      var key = this.next();
      if (!key) break;
      if (key.t !== 'name') continue;
      this.skipWS();
      if (s.charAt(this.p) === '>' && s.charAt(this.p + 1) === '>') { this.p += 2; break; }
      var val = this.next();
      if (!val) break;
      dict[key.v] = val;
    }
    return Tok('dict', dict);
  };

  /* ==========================================================
   * 3. PDF 문서 (오브젝트 스캔 · 스트림 해제 · 페이지 트리)
   * ========================================================== */
  function PdfDoc(u8) {
    this.u8 = u8;
    this.s = bytesToLatin1(u8);
    this.objects = {};   /* num -> { dictText, streamStart, streamLen } */
    this.parseCache = {};
    this.embedded = {};  /* 오브젝트 스트림 안에 든 오브젝트 */
    this.isEncrypted = false;
    this.scanned = false;
  }

  PdfDoc.prototype.scan = function () {
    var s = this.s, re = /(\d{1,10})\s+(\d{1,5})\s+obj\b/g, m;
    if (s.lastIndexOf('%PDF-', 2048) < 0 && s.indexOf('%PDF-') < 0) {
      var e0 = new Error('notpdf');
      e0.code = 'NOT_PDF';
      throw e0;
    }
    while ((m = re.exec(s)) !== null) {
      var num = parseInt(m[1], 10);
      var body = m.index + m[0].length;
      var end = s.indexOf('endobj', body);
      if (end < 0) end = s.length;
      var seg = s.slice(body, end);
      var rec = { dictText: seg, streamStart: -1, streamLen: 0 };
      var si = seg.search(/(^|[^A-Za-z0-9])stream\b/);
      if (si >= 0) {
        rec.dictText = seg.slice(0, si);
        var p = body + si + seg.slice(si).indexOf('stream') + 6;
        if (s.charCodeAt(p) === 13) p++;
        if (s.charCodeAt(p) === 10) p++;
        rec.streamStart = p;
        var lm = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(rec.dictText);
        var len = lm ? parseInt(lm[1], 10) : -1;
        var look = len > 0 ? s.substr(p + len, 32) : '';
        if (len > 0 && /^\s*endstream/.test(look)) {
          rec.streamLen = len;
        } else {
          var es = s.indexOf('endstream', p);
          if (es < 0) es = end;
          var stop = es;
          if (s.charCodeAt(stop - 1) === 10) stop--;
          if (s.charCodeAt(stop - 1) === 13) stop--;
          rec.streamLen = Math.max(0, stop - p);
        }
      }
      this.objects[num] = rec;
      re.lastIndex = Math.min(end, s.length);
    }

    /* 암호화 여부 */
    if (/\/Encrypt\s*(\d+\s+\d+\s+R|<<)/.test(s)) this.isEncrypted = true;

    /* 오브젝트 스트림 안의 오브젝트 꺼내기 */
    var nums = Object.keys(this.objects), i;
    for (i = 0; i < nums.length; i++) {
      var rec2 = this.objects[nums[i]];
      if (!/\/Type\s*\/ObjStm/.test(rec2.dictText)) continue;
      try { this.readObjStream(parseInt(nums[i], 10)); } catch (e) { /* 무시 */ }
    }
    this.scanned = true;
  };

  PdfDoc.prototype.rawStream = function (num) {
    var rec = this.objects[num];
    if (!rec || rec.streamStart < 0) return null;
    return this.u8.subarray(rec.streamStart, rec.streamStart + rec.streamLen);
  };

  PdfDoc.prototype.readObjStream = function (num) {
    var dict = this.dictOf(num);
    if (!dict) return;
    var n = dict.N ? dict.N.v : 0;
    var first = dict.First ? dict.First.v : 0;
    var data = this.stream(num);
    if (!data) return;
    var text = bytesToLatin1(data);
    var head = text.slice(0, first).trim().split(/\s+/);
    for (var i = 0; i + 1 < head.length && i < n * 2; i += 2) {
      var onum = parseInt(head[i], 10);
      var off = parseInt(head[i + 1], 10);
      if (!isFinite(onum) || !isFinite(off)) continue;
      var parser = new PdfParser(text, first + off);
      try {
        var tok = parser.next();
        if (tok) this.embedded[onum] = tok;
      } catch (e) { /* 무시 */ }
    }
  };

  PdfDoc.prototype.obj = function (num) {
    if (this.parseCache[num] !== undefined) return this.parseCache[num];
    var out = null;
    var rec = this.objects[num];
    if (rec) {
      try {
        var tok = new PdfParser(rec.dictText, 0).next();
        if (tok) out = tok;
      } catch (e) { out = null; }
    }
    if (out === null && this.embedded[num]) out = this.embedded[num];
    this.parseCache[num] = out;
    return out;
  };

  PdfDoc.prototype.deref = function (tok) {
    var guard = 0;
    while (tok && tok.t === 'ref' && guard++ < 8) {
      var next = this.obj(tok.v[0]);
      if (!next) return null;
      tok = next;
    }
    return tok;
  };

  PdfDoc.prototype.dictOf = function (num) {
    var tok = this.obj(num);
    tok = this.deref(tok);
    return tok && tok.t === 'dict' ? tok.v : null;
  };

  /* 스트림 필터 적용 */
  PdfDoc.prototype.stream = function (num) {
    var dict = this.dictOf(num);
    if (!dict) return null;
    var data = this.rawStream(num);
    if (!data) return null;
    var filters = [];
    var f = this.deref(dict.Filter);
    if (f) {
      if (f.t === 'name') filters.push(f.v);
      else if (f.t === 'arr') {
        for (var i = 0; i < f.v.length; i++) {
          var fi = this.deref(f.v[i]);
          if (fi && fi.t === 'name') filters.push(fi.v);
        }
      }
    }
    var bytes = data;
    for (var k = 0; k < filters.length; k++) {
      var name = filters[k];
      if (name === 'FlateDecode' || name === 'Fl') bytes = flateDecode(bytes);
      else if (name === 'ASCIIHexDecode' || name === 'AHx') bytes = asciiHexDecode(bytes);
      else if (name === 'ASCII85Decode' || name === 'A85') bytes = ascii85Decode(bytes);
      else return null; /* 이미지 필터 등 — 텍스트 아님 */
    }
    return bytes;
  };

  /* 페이지 트리 */
  PdfDoc.prototype.pageList = function () {
    var self = this, list = [], seen = {};
    var rootRef = null;
    var m = /\/Root\s+(\d+)\s+(\d+)\s+R/g, mm, last = null;
    while ((mm = m.exec(this.s)) !== null) last = mm;
    if (last) rootRef = parseInt(last[1], 10);

    function walk(tok, inherited, depth) {
      if (depth > 64) return;
      var d = self.deref(tok);
      if (!d || d.t !== 'dict') return;
      var v = d.v;
      var typeTok = self.deref(v.Type);
      var type = typeTok && typeTok.t === 'name' ? typeTok.v : '';
      var res = v.Resources !== undefined ? v.Resources : inherited;
      if (type === 'Pages' || (!type && v.Kids)) {
        var kids = self.deref(v.Kids);
        if (kids && kids.t === 'arr') {
          for (var i = 0; i < kids.v.length; i++) walk(kids.v[i], res, depth + 1);
        }
      } else if (type === 'Page') {
        list.push({ dict: v, resources: res });
      }
    }

    if (rootRef) {
      var catalog = this.dictOf(rootRef);
      if (catalog && catalog.Pages) walk(catalog.Pages, null, 0);
    }
    if (!list.length) {
      /* 폴백: /Type /Page 오브젝트를 번호순으로 */
      var nums = Object.keys(this.objects).map(Number).sort(function (a, b) { return a - b; });
      for (var i = 0; i < nums.length; i++) {
        var dd = this.dictOf(nums[i]);
        if (!dd) continue;
        var t = dd.Type && dd.Type.t === 'name' ? dd.Type.v : '';
        if (t === 'Page' && !seen[nums[i]]) {
          seen[nums[i]] = 1;
          list.push({ dict: dd, resources: dd.Resources });
        }
      }
    }
    return list;
  };

  PdfDoc.prototype.pageContent = function (page) {
    var contents = page.dict.Contents;
    if (!contents) return '';
    var parts = [], self = this;
    function push(tok) {
      if (!tok) return;
      if (tok.t === 'ref') {
        try {
          var b = self.stream(tok.v[0]);
          if (b) parts.push(bytesToLatin1(b));
        } catch (e) { /* 무시 */ }
      } else if (tok.t === 'arr') {
        for (var i = 0; i < tok.v.length; i++) push(tok.v[i]);
      }
    }
    push(contents);
    return parts.join('\n');
  };

  /* ==========================================================
   * 4. 글꼴 · 문자 코드 → 유니코드
   * ========================================================== */
  var CP1252 = {
    0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡',
    0x88: 'ˆ', 0x89: '‰', 0x8a: 'Š', 0x8b: '‹', 0x8c: 'Œ', 0x8e: 'Ž',
    0x91: '\u2018', 0x92: '\u2019', 0x93: '\u201C', 0x94: '\u201D', 0x95: '•', 0x96: '–', 0x97: '—',
    0x98: '˜', 0x99: '™', 0x9a: 'š', 0x9b: '›', 0x9c: 'œ', 0x9e: 'ž', 0x9f: 'Ÿ'
  };

  var GLYPHS = {
    space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%',
    ampersand: '&', quotesingle: "'", parenleft: '(', parenright: ')', asterisk: '*',
    plus: '+', comma: ',', hyphen: '-', period: '.', slash: '/', zero: '0', one: '1', two: '2',
    three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', colon: ':',
    semicolon: ';', less: '<', equal: '=', greater: '>', question: '?', at: '@',
    bracketleft: '[', backslash: '\\', bracketright: ']', asciicircum: '^', underscore: '_',
    grave: '`', braceleft: '{', bar: '|', braceright: '}', asciitilde: '~',
    won: '₩', endash: '–', emdash: '—', bullet: '•', middot: '·', periodcentered: '·',
    quoteleft: '\u2018', quoteright: '\u2019', quotedblleft: '\u201C', quotedblright: '\u201D',
    quotedblbase: '\u201E', ellipsis: '…', minus: '−', degree: '°', plusminus: '±',
    multiply: '×', divide: '÷', nbspace: ' ', copyright: '©', registered: '®', trademark: '™'
  };

  function glyphToUnicode(name) {
    if (!name) return null;
    if (GLYPHS[name]) return GLYPHS[name];
    var m = /^uni([0-9A-Fa-f]{4,6})$/.exec(name);
    if (m) {
      var cp = parseInt(m[1], 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : null;
    }
    m = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
    if (m) {
      var cp2 = parseInt(m[1], 16);
      return cp2 <= 0x10ffff ? String.fromCodePoint(cp2) : null;
    }
    if (name.length === 1) return name;
    return null;
  }

  /* ToUnicode CMap 파싱: code(문자열) → 유니코드 문자열 */
  function parseToUnicode(text) {
    var map = {}, codeLen = 0, m, i;

    var cs = /begincodespacerange([\s\S]*?)endcodespacerange/g;
    while ((m = cs.exec(text)) !== null) {
      var hexes = m[1].match(/<([0-9A-Fa-f]+)>/g) || [];
      if (hexes.length) {
        var len = hexes[0].replace(/[<>\s]/g, '').length / 2;
        if (len > codeLen) codeLen = len;
      }
    }
    if (!codeLen) {
      if (/begincodespacerange[\s\S]*?<[0-9A-Fa-f]{4}>\s*<[0-9A-Fa-f]{4}>/.test(text)) codeLen = 2;
      else codeLen = 1;
    }

    var bc = /beginbfchar([\s\S]*?)endbfchar/g;
    while ((m = bc.exec(text)) !== null) {
      var pairs = m[1].match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g) || [];
      for (i = 0; i < pairs.length; i++) {
        var pm = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/.exec(pairs[i]);
        if (!pm) continue;
        map[normKey(pm[1])] = utf16beHexToString(pm[2]);
      }
    }

    var br = /beginbfrange([\s\S]*?)endbfrange/g;
    while ((m = br.exec(text)) !== null) {
      var body = m[1];
      var re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<[0-9A-Fa-f]*>|\[[^\]]*\])/g, r;
      while ((r = re.exec(body)) !== null) {
        var lo = parseInt(r[1], 16), hi = parseInt(r[2], 16);
        if (!isFinite(lo) || !isFinite(hi) || hi < lo || hi - lo > 65535) continue;
        var width = r[1].length;
        if (r[3].charAt(0) === '[') {
          var items = r[3].match(/<([0-9A-Fa-f]*)>/g) || [];
          for (i = 0; i < items.length && lo + i <= hi; i++) {
            map[normKey(padHex(lo + i, width))] = utf16beHexToString(items[i].replace(/[<>]/g, ''));
          }
        } else {
          var dst = r[3].replace(/[<>]/g, '');
          var base = utf16beHexToString(dst);
          if (!base) continue;
          var lastCp = base.charCodeAt(base.length - 1);
          for (i = 0; lo + i <= hi; i++) {
            var key2 = normKey(padHex(lo + i, width));
            if (i === 0) map[key2] = base;
            else {
              var head = base.slice(0, base.length - 1);
              map[key2] = head + String.fromCharCode((lastCp + i) & 0xffff);
            }
          }
        }
      }
    }
    return { map: map, codeLen: codeLen };
  }

  function normKey(hexStr) {
    var h = String(hexStr).toLowerCase().replace(/[^0-9a-f]/g, '');
    h = h.replace(/^0+(?=..)/, '');
    return h;
  }

  function padHex(num, width) {
    var h = num.toString(16);
    while (h.length < width) h = '0' + h;
    return h.toLowerCase();
  }

  function keyFor(code, len) {
    var h = code.toString(16);
    while (h.length < len * 2) h = '0' + h;
    return normKey(h);
  }

  function makeFontDecoder(doc, fontDict) {
    var dec = { codeLen: 1, map: null, widths: null, firstChar: 0, isType0: false, name: '' };
    if (!fontDict) return dec;
    var sub = doc.deref(fontDict.Subtype);
    dec.isType0 = !!(sub && sub.t === 'name' && sub.v === 'Type0');
    dec.name = fontDict.BaseFont && fontDict.BaseFont.t === 'name' ? fontDict.BaseFont.v : '';

    /* Adobe CJK CMap(UniKS-UCS2-H 등)은 코드가 곧 UCS-2라 ToUnicode 없이도 읽을 수 있다 */
    var encTok0 = fontDict.Encoding;
    if (encTok0 && encTok0.t === 'name') {
      var encName0 = encTok0.v;
      dec.ucs2 = /^Uni[A-Za-z0-9]+-(UCS2|UTF16)/i.test(encName0) || /-(UCS2|UTF16)-[HV]$/i.test(encName0);
    }

    var tu = fontDict.ToUnicode;
    if (tu && tu.t === 'ref') {
      try {
        var cmapBytes = doc.stream(tu.v[0]);
        if (cmapBytes) {
          var parsed = parseToUnicode(bytesToLatin1(cmapBytes));
          dec.map = parsed.map;
          dec.codeLen = dec.isType0 ? (parsed.codeLen || 2) : 1;
        }
      } catch (e) { /* 무시 */ }
    }
    if (dec.isType0 && !dec.map) dec.codeLen = 2;

    /* 폭 정보 (좌표 전진 근사용) */
    var widths = doc.deref(fontDict.Widths);
    if (widths && widths.t === 'arr') {
      var arr = [];
      for (var i = 0; i < widths.v.length; i++) {
        var w = doc.deref(widths.v[i]);
        arr.push(w && w.t === 'num' ? w.v : 0);
      }
      dec.widths = arr;
      var fc = doc.deref(fontDict.FirstChar);
      dec.firstChar = fc && fc.t === 'num' ? fc.v : 0;
    }

    /* /Differences 글리프 이름 → 유니코드 */
    var enc = doc.deref(fontDict.Encoding);
    if (enc && enc.t === 'dict') {
      var diffs = doc.deref(enc.v.Differences);
      if (diffs && diffs.t === 'arr') {
        var code = 0, diffMap = {};
        for (var k = 0; k < diffs.v.length; k++) {
          var it = diffs.v[k];
          if (it.t === 'num') code = it.v;
          else if (it.t === 'name') {
            var u = glyphToUnicode(it.v);
            if (u != null) diffMap[code] = u;
            code++;
          }
        }
        dec.diffMap = diffMap;
      }
    }
    return dec;
  }

  function decodeCodes(dec, bytes) {
    var out = '', i = 0, n = bytes.length, len = dec.codeLen || 1;
    if (dec.isType0) {
      if (!dec.map) {
        /* UCS-2/UTF-16 코드맵이면 2바이트 코드를 그대로 유니코드로 읽는다 */
        if (!dec.ucs2) return '';
        while (i + 1 < n) {
          var hi2 = (bytes.charCodeAt(i) << 8) | bytes.charCodeAt(i + 1);
          i += 2;
          if (hi2 >= 0xd800 && hi2 <= 0xdbff && i + 1 < n) {
            var lo2 = (bytes.charCodeAt(i) << 8) | bytes.charCodeAt(i + 1);
            i += 2;
            out += String.fromCharCode(hi2, lo2);
          } else out += String.fromCharCode(hi2);
        }
        return out;
      }
      while (i + 1 < n) {
        var code2 = (bytes.charCodeAt(i) << 8) | bytes.charCodeAt(i + 1);
        var v2 = dec.map[keyFor(code2, 2)];
        out += v2 === undefined ? '' : v2;
        i += 2;
      }
      return out;
    }
    for (; i < n; i++) {
      var code = bytes.charCodeAt(i);
      if (dec.map) {
        var v = dec.map[keyFor(code, 1)];
        if (v !== undefined) { out += v; continue; }
      }
      if (dec.diffMap && dec.diffMap[code] !== undefined) { out += dec.diffMap[code]; continue; }
      out += CP1252[code] || String.fromCharCode(code);
    }
    return out;
  }

  function advanceOf(dec, bytes, size, hScale) {
    var w = 0, i = 0, n = bytes.length;
    if (dec.widths && !dec.isType0) {
      for (; i < n; i++) {
        var code = bytes.charCodeAt(i);
        var idx = code - dec.firstChar;
        var width = idx >= 0 && idx < dec.widths.length ? dec.widths[idx] : 500;
        w += (width || 500) / 1000;
      }
    } else {
      /* 근사: 한글·CJK는 1em, 그 외 0.5em */
      for (; i < n; i++) {
        var c = bytes.charCodeAt(i);
        var isWide = (c >= 0x20 && c < 0x7f) ? false : true;
        w += isWide ? 1 : 0.5;
      }
    }
    return w * size * (hScale || 1);
  }

  /* ==========================================================
   * 5. 컨텐츠 스트림 해석 → 텍스트 조각(좌표 포함)
   * ========================================================== */
  function extractPageItems(doc, content, resources) {
    var items = [];
    if (!content) return items;

    var fonts = {};
    var resDict = doc.deref(resources);
    if (resDict && resDict.t === 'dict') {
      var fontRes = doc.deref(resDict.v.Font);
      if (fontRes && fontRes.t === 'dict') {
        for (var key in fontRes.v) {
          if (!Object.prototype.hasOwnProperty.call(fontRes.v, key)) continue;
          try {
            var fd = doc.deref(fontRes.v[key]);
            fonts[key] = makeFontDecoder(doc, fd && fd.t === 'dict' ? fd.v : null);
          } catch (e) { fonts[key] = makeFontDecoder(doc, null); }
        }
      }
    }

    var parser = new PdfParser(content, 0);
    var ops = [], tok;
    var tm = [1, 0, 0, 1, 0, 0], tlm = [1, 0, 0, 1, 0, 0];
    var ctm = [1, 0, 0, 1, 0, 0], ctmStack = [];
    var size = 12, leading = 0, font = null, hScale = 1, charSpace = 0, wordSpace = 0, rise = 0;

    function mul(m1, m2) {
      return [
        m1[0] * m2[0] + m1[1] * m2[2], m1[0] * m2[1] + m1[1] * m2[3],
        m1[2] * m2[0] + m1[3] * m2[2], m1[2] * m2[1] + m1[3] * m2[3],
        m1[4] * m2[0] + m1[5] * m2[2] + m2[4], m1[4] * m2[1] + m1[5] * m2[3] + m2[5]
      ];
    }
    function scaleOf(m) {
      var det = Math.abs(m[0] * m[3] - m[1] * m[2]);
      return det > 0 ? Math.sqrt(det) : 1;
    }
    function devPos(x, y) {
      return {
        x: x * ctm[0] + y * ctm[2] + ctm[4],
        y: x * ctm[1] + y * ctm[3] + ctm[5]
      };
    }

    function moveText(tx, ty) {
      tlm = [tlm[0], tlm[1], tlm[2], tlm[3], tlm[4] + tx * tlm[0] + ty * tlm[2], tlm[5] + tx * tlm[1] + ty * tlm[3]];
      tm = tlm.slice();
    }
    function setTextMatrix(a, b, c, d, e, f) {
      tm = [a, b, c, d, e, f];
      tlm = [a, b, c, d, e, f];
    }
    function showString(bytes) {
      var text = decodeCodes(font || { codeLen: 1 }, bytes);
      var eff = size * scaleOf(tm) * scaleOf(ctm);
      if (!eff) eff = size;
      if (!text) {
        tm[4] += advanceOf(font || {}, bytes, size, hScale);
        return;
      }
      var pos = devPos(tm[4], tm[5] + rise);
      items.push({ x: pos.x, y: pos.y, size: eff, text: text });
      tm[4] += advanceOf(font || {}, bytes, size, hScale) + charSpace * bytes.length;
    }

    var guard = 0;
    while ((tok = parser.next()) !== null) {
      if (++guard > 4000000) break;
      if (tok.t !== 'kw') { ops.push(tok); continue; }
      var op = tok.v;

      switch (op) {
        case 'q':
          ctmStack.push(ctm.slice());
          break;
        case 'Q':
          if (ctmStack.length) ctm = ctmStack.pop();
          break;
        case 'cm':
          if (ops.length >= 6) {
            var m6 = [ops[ops.length - 6].v, ops[ops.length - 5].v, ops[ops.length - 4].v,
              ops[ops.length - 3].v, ops[ops.length - 2].v, ops[ops.length - 1].v];
            ctm = mul(m6, ctm);
          }
          break;
        case 'BT':
          setTextMatrix(1, 0, 0, 1, 0, 0);
          break;
        case 'ET':
          break;
        case 'Tf':
          if (ops.length >= 2) {
            var fname = ops[ops.length - 2];
            var fsize = ops[ops.length - 1];
            if (fname && fname.t === 'name') font = fonts[fname.v] || null;
            if (fsize && fsize.t === 'num') size = fsize.v;
          }
          break;
        case 'Td':
          if (ops.length >= 2) moveText(ops[ops.length - 2].v, ops[ops.length - 1].v);
          break;
        case 'TD':
          if (ops.length >= 2) { leading = -ops[ops.length - 1].v; moveText(ops[ops.length - 2].v, ops[ops.length - 1].v); }
          break;
        case 'Tm':
          if (ops.length >= 6) {
            var a = ops[ops.length - 6].v, b = ops[ops.length - 5].v, c = ops[ops.length - 4].v,
              d = ops[ops.length - 3].v, e = ops[ops.length - 2].v, ff = ops[ops.length - 1].v;
            setTextMatrix(a, b, c, d, e, ff);
          }
          break;
        case 'T*':
          moveText(0, -leading);
          break;
        case 'TL':
          if (ops.length >= 1) leading = ops[ops.length - 1].v;
          break;
        case 'Tc':
          if (ops.length >= 1) charSpace = ops[ops.length - 1].v;
          break;
        case 'Tw':
          if (ops.length >= 1) wordSpace = ops[ops.length - 1].v;
          break;
        case 'Tz':
          if (ops.length >= 1) hScale = ops[ops.length - 1].v / 100;
          break;
        case 'Ts':
          if (ops.length >= 1) rise = ops[ops.length - 1].v;
          break;
        case 'Tj':
          if (ops.length >= 1 && ops[ops.length - 1].t === 'str') showString(ops[ops.length - 1].v);
          break;
        case "'":
          moveText(0, -leading);
          if (ops.length >= 1 && ops[ops.length - 1].t === 'str') showString(ops[ops.length - 1].v);
          break;
        case '"':
          if (ops.length >= 3) {
            wordSpace = ops[ops.length - 3].v;
            charSpace = ops[ops.length - 2].v;
            moveText(0, -leading);
            if (ops[ops.length - 1].t === 'str') showString(ops[ops.length - 1].v);
          }
          break;
        case 'TJ':
          if (ops.length >= 1 && ops[ops.length - 1].t === 'arr') {
            var arrv = ops[ops.length - 1].v;
            for (var i = 0; i < arrv.length; i++) {
              var el = arrv[i];
              if (el.t === 'str') showString(el.v);
              else if (el.t === 'num') {
                var shift = -el.v / 1000 * size * hScale;
                tm[4] += shift;
                if (el.v < -180) {
                  items.push({ x: tm[4], y: tm[5] + rise, size: size, text: ' ', gap: true });
                }
              }
            }
          }
          break;
        case 'BI':
          /* 인라인 이미지: ID 와 EI 사이를 건너뛰기 */
          if (parser.p < parser.s.length) {
            var idm = /(^|\s)ID\s/.exec(parser.s.slice(parser.p, parser.p + 200));
            if (idm) {
              var imgStart = parser.p + idm.index + idm[0].length;
              var ei = parser.s.indexOf('EI', imgStart);
              parser.p = ei > 0 ? ei + 2 : parser.s.length;
            }
          }
          break;
        default:
          break;
      }
      ops.length = 0;
    }
    return items;
  }

  /* 조각(items) → 줄(lines: y·fragments) */
  function itemsToLines(items) {
    if (!items.length) return [];
    var sorted = items.slice().sort(function (a, b) {
      if (Math.abs(b.y - a.y) > 1.2) return b.y - a.y;
      return a.x - b.x;
    });
    var lines = [], cur = null;
    for (var i = 0; i < sorted.length; i++) {
      var it = sorted[i];
      var tol = Math.max(2, Math.min(7, (it.size || 10) * 0.5));
      if (!cur || Math.abs(cur.y - it.y) > tol) {
        cur = { y: it.y, items: [] };
        lines.push(cur);
      }
      cur.items.push(it);
    }
    var out = [];
    for (var l = 0; l < lines.length; l++) {
      var ln = lines[l];
      ln.items.sort(function (a, b) { return a.x - b.x; });
      var frags = [], text = '', prev = null;
      for (var k = 0; k < ln.items.length; k++) {
        var item = ln.items[k];
        if (!item.text) continue;
        var sz = item.size || 10;
        if (prev) {
          var gap = item.x - prev.endX;
          if (gap > sz * 0.28 && !/\s$/.test(text) && !/^\s/.test(item.text)) {
            text += ' ';
          }
          if (gap > sz * 1.1) {
            frags.push({ x: item.x, text: item.text, w: approxWidth(item.text, sz) });
            prev = { endX: item.x + approxWidth(item.text, sz), y: item.y, size: sz };
            text += item.text;
            continue;
          }
        }
        if (!prev) frags.push({ x: item.x, text: item.text, w: approxWidth(item.text, sz) });
        else {
          var lastFrag = frags[frags.length - 1];
          if (lastFrag) {
            lastFrag.text += item.text;
            lastFrag.w = approxWidth(lastFrag.text, sz);
          }
        }
        text += item.text;
        prev = { endX: item.x + approxWidth(item.text, sz), y: item.y, size: sz };
      }
      var clean = text.replace(/[ \t]+/g, ' ').replace(/\u00a0/g, ' ').trim();
      if (clean) out.push({ y: ln.y, text: clean, frags: frags.length ? frags : [{ x: ln.items[0].x, text: clean, w: approxWidth(clean, ln.items[0].size || 10) }] });
    }
    return out;
  }

  function approxWidth(text, size) {
    var w = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      w += c > 0x2000 ? 1 : 0.5;
    }
    return w * size;
  }

  /* ==========================================================
   * 6. PDF 전체 → 줄 목록
   * ========================================================== */
  function extractText(u8) {
    var doc = new PdfDoc(u8);
    doc.scan();
    if (doc.isEncrypted) {
      var err = new Error('encrypted');
      err.code = 'ENCRYPTED';
      throw err;
    }
    var pages = doc.pageList();
    if (!pages.length) {
      var e2 = new Error('nopages');
      e2.code = 'NO_PAGES';
      throw e2;
    }
    var lines = [], total = 0;
    for (var i = 0; i < pages.length; i++) {
      var content = doc.pageContent(pages[i]);
      var items = extractPageItems(doc, content, pages[i].resources);
      var pageLines = itemsToLines(items);
      for (var k = 0; k < pageLines.length; k++) {
        var ln = pageLines[k];
        total += ln.text.length;
        lines.push({ page: i + 1, y: ln.y, text: ln.text, frags: ln.frags });
      }
    }
    return { pages: pages.length, lines: lines, hasText: total >= 20, charCount: total, doc: doc };
  }

  /* ==========================================================
   * 7. 표 재구성 (좌표 열 묶기 + 헤더 인식 + 패턴 추출)
   * ========================================================== */
  var HEADER_WORDS = ['날짜', '일자', '거래일', '사용일', '승인일', '정산일', '주문일', '결제일', '이용일',
    '가맹점', '이용내역', '사용내역', '거래내역', '내역', '적요', '항목', '상품', '품목', '내용', '상호',
    '금액', '사용금액', '승인금액', '거래금액', '결제금액', '판매금액', '정산금액', '입금', '출금', '지출', '수입',
    '잔액', '비고', '수수료', '할부', '구분', '분류', '메모', '거래처', '주문번호', '카드번호', '부가세', '공급가'];

  var SUMMARY_RE = /^(합\s*계|총\s*계|소\s*계|누\s*계|총\s*합|이월|잔\s*액\s*합|합계금액|total)/i;
  var NOISE_RE = /(명세서|이용대금|청구|결제예정|카드번호|회원번호|귀하|페이지|page|발행일|출력일|전화|고객센터|www\.|http|@)/i;

  function findHeaderRow(cells) {
    for (var i = 0; i < cells.length; i++) {
      var row = cells[i];
      var hits = 0, nonEmpty = 0;
      for (var k = 0; k < row.length; k++) {
        var c = String(row[k] || '').trim();
        if (!c) continue;
        nonEmpty++;
        var flat = c.replace(/\s+/g, '');
        for (var h = 0; h < HEADER_WORDS.length; h++) {
          if (flat.indexOf(HEADER_WORDS[h]) >= 0 && flat.length <= 12) { hits++; break; }
        }
      }
      if (hits >= 2 && hits >= Math.ceil(nonEmpty * 0.5)) return i;
    }
    return -1;
  }

  /* 한 줄 → 셀 목록 (x·폭 포함) */
  function lineCells(line) {
    var fr = line.frags || [];
    var i;
    if (fr.length > 1) {
      var merged = [];
      for (i = 0; i < fr.length; i++) {
        var cur = fr[i];
        var last = merged.length ? merged[merged.length - 1] : null;
        var curW = cur.w || approxWidth(cur.text, 9);
        if (last && cur.x - (last.x + last.w) < 9) {
          last.text = (last.text + ' ' + cur.text).replace(/\s+/g, ' ').trim();
          last.w = Math.max(last.w, cur.x + curW - last.x);
        } else {
          merged.push({ x: cur.x, w: curW, text: cur.text });
        }
      }
      if (merged.length > 1) return { mode: 'pdf', cells: merged };
    }
    var sp = splitCells(line.text);
    if (fr.length === 1 && sp.cells.length === 1) {
      return { mode: 'pdf', cells: [{ x: fr[0].x, w: fr[0].w || approxWidth(fr[0].text, 9), text: line.text.trim() }] };
    }
    return sp;
  }

  /* 좌표 기준으로 셀을 열에 배정 (숫자는 오른쪽 끝, 글자는 왼쪽 시작을 기준) */
  function assignToColumns(cells, columns) {
    var i, k, out = [], used = [], cellUsed = [];
    for (i = 0; i < columns.length; i++) out.push('');
    var pairs = [];
    for (i = 0; i < cells.length; i++) {
      var c = cells[i];
      if (!c.text) continue;
      var isNum = parseAmount(c.text) !== null;
      for (k = 0; k < columns.length; k++) {
        var col = columns[k];
        var d;
        if (isNum && col.numeric) d = Math.abs((c.x + (c.w || 0)) - (col.x + (col.w || 0)));
        else if (!isNum && !col.numeric) d = Math.abs(c.x - col.x);
        else d = Math.abs(c.x - col.x) * 1.6 + 20;
        pairs.push({ c: i, k: k, d: d });
      }
    }
    pairs.sort(function (a, b) { return a.d - b.d; });
    for (i = 0; i < pairs.length; i++) {
      var p = pairs[i];
      if (cellUsed[p.c] || used[p.k]) continue;
      cellUsed[p.c] = 1; used[p.k] = 1;
      out[p.k] = cells[p.c].text;
    }
    for (i = 0; i < cells.length; i++) {
      if (cellUsed[i] || !cells[i].text) continue;
      var best = 0, bestD = Infinity;
      for (k = 0; k < columns.length; k++) {
        var dd = Math.abs(cells[i].x - columns[k].x);
        if (dd < bestD) { bestD = dd; best = k; }
      }
      out[best] = (out[best] ? out[best] + ' ' : '') + cells[i].text;
    }
    return out;
  }

  function headerHits(row) {
    var hits = 0, nonEmpty = 0;
    for (var k = 0; k < row.length; k++) {
      var c = String(row[k] || '').trim();
      if (!c) continue;
      nonEmpty++;
      var flat = c.replace(/\s+/g, '');
      if (flat.length > 14) continue;
      for (var h = 0; h < HEADER_WORDS.length; h++) {
        if (flat.indexOf(HEADER_WORDS[h]) === 0 || flat === HEADER_WORDS[h]) { hits++; break; }
      }
    }
    return { hits: hits, nonEmpty: nonEmpty };
  }

  function rowLooksLikeData(cells) {
    for (var i = 0; i < cells.length; i++) {
      var t = (cells[i].text || '').trim();
      if (!t) continue;
      if (looksLikeDate(t)) return true;
      if (parseAmount(t) !== null) return true;
    }
    return false;
  }

  function splitCells(text) {
    var i, m, out = [], mode = 'spaces';
    if (text.indexOf('\t') >= 0) {
      mode = 'tab';
      var parts = text.split(/\t+/);
      var pos = 0;
      for (i = 0; i < parts.length; i++) {
        out.push({ x: pos, w: parts[i].length, text: parts[i].trim() });
        pos += parts[i].length + 1;
      }
      return { mode: mode, cells: out };
    }
    if (/\s*\|\s*/.test(text) && text.indexOf('|') >= 0) {
      mode = 'pipe';
      var re = /\s*\|\s*/g;
      var lastEnd = -1, count = 0;
      out = [];
      re.lastIndex = 0;
      var cursor = 0;
      while ((m = re.exec(text)) !== null) {
        out.push({ x: cursor, w: m.index - cursor, text: text.slice(cursor, m.index).trim() });
        cursor = m.index + m[0].length;
      }
      out.push({ x: cursor, w: text.length - cursor, text: text.slice(cursor).trim() });
      return { mode: mode, cells: out };
    }
    if (/\s{2,}/.test(text)) {
      mode = 'spaces';
      var gap = /\s{2,}/g, start = 0;
      out = [];
      gap.lastIndex = 0;
      while ((m = gap.exec(text)) !== null) {
        out.push({ x: start, w: m.index - start, text: text.slice(start, m.index).trim() });
        start = m.index + m[0].length;
      }
      out.push({ x: start, w: text.length - start, text: text.slice(start).trim() });
      return { mode: mode, cells: out };
    }
    return { mode: 'single', cells: [{ x: 0, w: text.length, text: text.trim() }] };
  }

  /* 숫자/날짜 패턴 */
  var AMOUNT_RE = /^[-+(]?\s*[₩]?\s*\d{1,3}(?:,\d{3})+(?:\.\d+)?\s*[-)]?\s*(?:원)?$/;
  var AMOUNT_PLAIN_RE = /^[-+(]?\s*[₩]?\s*\d{3,12}(?:\.\d{1,2})?\s*[-)]?\s*(?:원)?$/;
  var DATE_PATTERNS = [
    /^(\d{4})[-./년]\s?(\d{1,2})[-./월]\s?(\d{1,2})일?$/,
    /^(\d{4})[-./년]\s?(\d{1,2})[-./월]\s?(\d{1,2})일?\s+(\d{1,2}:\d{2})?/,
    /^(\d{2})[-./](\d{1,2})[-./](\d{1,2})(\s+\d{1,2}:\d{2})?$/,
    /^(\d{1,2})[-./월]\s?(\d{1,2})일?$/,
    /^(\d{4})(\d{2})(\d{2})$/
  ];

  function normDate(raw) {
    var s = String(raw).trim().replace(/\s+/g, ' ');
    var m = /^(\d{4})[-./년]?\s*(\d{1,2})[-./월]?\s*(\d{1,2})일?/.exec(s);
    if (m) return m[1] + '-' + pad2(m[2]) + '-' + pad2(m[3]);
    m = /^(\d{2})[-./](\d{1,2})[-./](\d{1,2})/.exec(s);
    if (m) {
      var y = parseInt(m[1], 10);
      return (y < 70 ? '20' : '19') + m[1] + '-' + pad2(m[2]) + '-' + pad2(m[3]);
    }
    m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
    if (m) return m[1] + '-' + m[2] + '-' + m[3];
    m = /^(\d{1,2})[-./월]\s*(\d{1,2})/.exec(s);
    if (m) return pad2(m[1]) + '-' + pad2(m[2]);
    return '';
  }

  function pad2(v) {
    var s = String(parseInt(v, 10));
    return s.length < 2 ? '0' + s : s;
  }

  function parseAmount(raw) {
    if (raw === null || raw === undefined) return null;
    var s = String(raw).trim();
    if (!s) return null;
    if (!/[0-9]/.test(s)) return null;
    if (!AMOUNT_RE.test(s) && !AMOUNT_PLAIN_RE.test(s)) return null;
    var neg = false;
    if (/^[-−(]/.test(s) || /\)$/.test(s)) neg = true;
    var digits = s.replace(/[^0-9.]/g, '');
    if (!digits) return null;
    var val = parseFloat(digits);
    if (!isFinite(val)) return null;
    return neg ? -val : val;
  }

  function looksLikeDate(raw) {
    var s = String(raw || '').trim();
    if (!s || s.length > 24) return false;
    for (var i = 0; i < DATE_PATTERNS.length; i++) if (DATE_PATTERNS[i].test(s)) return true;
    return false;
  }

  function hasDateAnywhere(text) {
    return /(\d{4}[-./년]\s?\d{1,2}[-./월]\s?\d{1,2})|(\d{2}[-./]\d{1,2}[-./]\d{1,2})|(\d{1,2}월\s?\d{1,2}일)/.test(text);
  }

  /* 한 줄에서 날짜/내용/금액 뽑기 (표 구조가 없을 때) */
  function parseLooseLine(text) {
    var s = String(text).replace(/\s+/g, ' ').trim();
    if (!s) return null;
    var dateVal = '', rest = s;
    var dm = /(\d{4}[-./년]\s?\d{1,2}[-./월]\s?\d{1,2}일?|\d{2}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}월\s?\d{1,2}일)/.exec(s);
    if (dm && dm.index <= 6) {
      dateVal = normDate(dm[1]);
      rest = (s.slice(0, dm.index) + ' ' + s.slice(dm.index + dm[1].length)).trim();
    }
    var tokens = rest.split(' ');
    var amounts = [];
    for (var i = tokens.length - 1; i >= 0 && amounts.length < 3; i--) {
      var a = parseAmount(tokens[i]);
      if (a !== null) { amounts.unshift({ i: i, v: a, raw: tokens[i] }); }
      else if (amounts.length) break;
    }
    var desc = rest, amount = null, extra = '';
    if (amounts.length) {
      amount = amounts[amounts.length - 1].v;
      var cut = amounts[0].i;
      desc = tokens.slice(0, cut).join(' ').trim();
      extra = tokens.slice(amounts[0].i).join(' ');
    }
    desc = desc.replace(/^[|\-–·:]+/, '').trim();
    if (!dateVal && !amount && !desc) return null;
    return { date: dateVal, desc: desc, amount: amount, extra: extra };
  }

  /* 줄 목록 → 표 */
  function buildTable(lines, opts) {
    opts = opts || {};
    var i, k, j;

    var rows = [];
    for (i = 0; i < lines.length; i++) {
      var split = lineCells(lines[i]);
      rows.push({
        cells: split.cells,
        mode: split.mode,
        text: lines[i].text,
        positional: split.mode === 'pdf' || split.mode === 'spaces',
        page: lines[i].page
      });
    }

    /* 헤더 행 고르기: 키워드 적중 + 이어지는 줄이 데이터처럼 보이는지 */
    var headerIdx = -1, bestScore = -1, bestHeaderCells = null;
    for (i = 0; i < rows.length; i++) {
      var hh = headerHits(rows[i].cells.map(function (c) { return c.text; }));
      if (hh.hits < 2) continue;
      var score = hh.hits;
      var matched = 0;
      for (j = i + 1; j < Math.min(rows.length, i + 16); j++) {
        if (rows[j].cells.length === rows[i].cells.length && rowLooksLikeData(rows[j].cells)) matched++;
        else if (rowLooksLikeData(rows[j].cells)) matched += 0.4;
      }
      score += matched * 3;
      if (score > bestScore) { bestScore = score; headerIdx = i; bestHeaderCells = rows[i].cells; }
    }

    var columns = [], dateIdx = -1, amountIdx = -1, hasHeader = false;

    if (headerIdx >= 0) {
      hasHeader = true;
      for (k = 0; k < bestHeaderCells.length; k++) {
        var nm = bestHeaderCells[k].text || ('열 ' + (k + 1));
        var flatNm = nm.replace(/\s+/g, '');
        columns.push({
          name: nm,
          x: bestHeaderCells[k].x,
          w: bestHeaderCells[k].w || approxWidth(nm, 9),
          numeric: /(금액|수수료|잔액|입금|출금|지출|수입|단가|수량|공급가|부가세|합계)/.test(flatNm),
          kind: 'text'
        });
      }
    }

    var dataRows = [];
    var stoppedBySummary = false;

    if (hasHeader) {
      var headerPositional = rows[headerIdx].positional && rows[headerIdx].mode !== 'tab' && rows[headerIdx].mode !== 'pipe';
      var colCount = columns.length;
      var headerSeen = rows[headerIdx].cells.map(function (c) { return c.text.replace(/\s+/g, ''); }).join('|');

      for (i = headerIdx + 1; i < rows.length; i++) {
        var r = rows[i];
        var texts = r.cells.map(function (c) { return c.text; });
        var joined = r.text.trim();
        if (!joined) continue;
        /* 페이지마다 반복되는 머리글은 건너뛰기 */
        if (r.cells.map(function (c) { return c.text.replace(/\s+/g, ''); }).join('|') === headerSeen) continue;
        /* 합계·총계 줄을 만나면 표 끝으로 본다 */
        if (/(합\s*계|총\s*계|소\s*계|누\s*계|총\s*합|합계금액)/.test(joined) && !hasDateAnywhere(joined)) {
          stoppedBySummary = true;
          break;
        }
        var isData = rowLooksLikeData(r.cells);
        if (!isData) {
          /* 날짜·금액이 없는 줄: 이어지는 설명이면 앞 행에 붙인다 */
          if (dataRows.length && joined.length <= 46 && !NOISE_RE.test(joined)) {
            var prevRow = dataRows[dataRows.length - 1];
            var tailIdx = colCount - 1;
            for (k = colCount - 1; k >= 0; k--) {
              var ct = String(prevRow[k] || '');
              if (ct && /[가-힣A-Za-z]/.test(ct)) { tailIdx = k; break; }
            }
            prevRow[tailIdx] = (prevRow[tailIdx] ? prevRow[tailIdx] + ' ' : '') + joined;
          }
          continue;
        }
        var mapped;
        if (r.mode === 'tab' || r.mode === 'pipe' || !r.positional) {
          mapped = [];
          for (k = 0; k < colCount; k++) mapped.push(texts[k] || '');
          if (texts.length > colCount) {
            mapped[colCount - 1] = texts.slice(colCount - 1).join(' ').trim();
          }
        } else if (!headerPositional) {
          mapped = [];
          for (k = 0; k < colCount; k++) mapped.push(texts[k] || '');
          if (texts.length > colCount) mapped[colCount - 1] = texts.slice(colCount - 1).join(' ').trim();
        } else {
          mapped = assignToColumns(r.cells, columns);
        }
        dataRows.push(mapped);
      }
    } else {
      /* 구조가 없을 때: 줄마다 날짜·내용·금액 패턴 추출 */
      columns = [
        { name: '날짜', x: 0, w: 0, kind: 'date' },
        { name: '내용', x: 0, w: 0, kind: 'text' },
        { name: '금액', x: 0, w: 0, kind: 'amount' }
      ];
      for (i = 0; i < rows.length; i++) {
        var joined2 = rows[i].text.trim();
        if (!joined2) continue;
        if (/(합\s*계|총\s*계|소\s*계|누\s*계|총\s*합)/.test(joined2) && !hasDateAnywhere(joined2)) continue;
        var p = parseLooseLine(joined2);
        if (!p) continue;
        if (!p.date && p.amount === null) continue;
        dataRows.push([p.date, p.desc, p.amount === null ? '' : p.amount]);
      }
    }

    /* 열 성격 판정 + 값 정규화 */
    for (k = 0; k < columns.length; k++) {
      var dateHit = 0, amtHit = 0, textHit = 0, seen = 0;
      for (i = 0; i < dataRows.length; i++) {
        var v = dataRows[i][k];
        var sv = v === null || v === undefined ? '' : String(v).trim();
        if (!sv) continue;
        seen++;
        if (looksLikeDate(sv)) dateHit++;
        else if (parseAmount(sv) !== null) amtHit++;
        else if (/[가-힣A-Za-z]/.test(sv)) textHit++;
      }
      if (!seen) {
        columns[k].kind = 'text';
        continue;
      }
      if (dateHit >= Math.max(1, seen * 0.5)) {
        columns[k].kind = 'date';
        if (dateIdx < 0) dateIdx = k;
      } else if (amtHit >= Math.max(1, seen * 0.6) && textHit < seen * 0.4) {
        columns[k].kind = 'amount';
      } else {
        columns[k].kind = 'text';
      }
    }

    for (i = 0; i < dataRows.length; i++) {
      for (k = 0; k < columns.length; k++) {
        var val = dataRows[i][k];
        var sval = val === null || val === undefined ? '' : String(val).trim();
        if (columns[k].kind === 'date' && sval) dataRows[i][k] = normDate(sval) || sval;
        else if (columns[k].kind === 'amount' && sval) {
          var pa = parseAmount(sval);
          dataRows[i][k] = pa === null ? sval : pa;
        }
      }
    }

    /* 금액 열 고르기 (합계 표시용) */
    var priority = [/정산금액/, /청구금액/, /결제금액/, /합계금액/, /사용금액/, /승인금액/, /거래금액/, /판매금액/, /금액/, /지출/, /출금/, /수수료/, /입금/];
    var bestPri = 999;
    for (k = 0; k < columns.length; k++) {
      if (columns[k].kind !== 'amount') continue;
      var nm2 = columns[k].name.replace(/\s+/g, '');
      if (/잔액/.test(nm2)) continue;
      var pr = 50;
      for (var pi = 0; pi < priority.length; pi++) {
        if (priority[pi].test(nm2)) { pr = pi; break; }
      }
      if (pr < bestPri) { bestPri = pr; amountIdx = k; }
    }
    if (amountIdx < 0) {
      for (k = 0; k < columns.length; k++) if (columns[k].kind === 'amount') { amountIdx = k; break; }
    }

    return {
      columns: columns,
      rows: dataRows,
      hasHeader: hasHeader,
      dateIdx: dateIdx,
      amountIdx: amountIdx,
      stoppedBySummary: stoppedBySummary,
      rowCount: dataRows.length
    };
  }

  function parsePastedText(text) {
    var lines = String(text || '').split(/\r?\n/).map(function (t) {
      return { text: t.replace(/\u00a0/g, ' ').replace(/[ \t]+$/, ''), frags: null, page: 1 };
    }).filter(function (l) { return l.text.trim() !== ''; });
    return buildTable(lines, {});
  }

  /* ==========================================================
   * 8. CSV (UTF-8 BOM) · XLSX(ZIP 직접 생성)
   * ========================================================== */
  function csvCell(v) {
    var s = v === null || v === undefined ? '' : String(v);
    if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function tableMatrix(table, opts) {
    opts = opts || {};
    var out = [];
    if (opts.header !== false) {
      out.push(table.columns.map(function (c) { return c.name; }));
    }
    for (var i = 0; i < table.rows.length; i++) out.push(table.rows[i].slice());
    return out;
  }

  function toCsv(table, opts) {
    var m = tableMatrix(table, opts);
    var lines = [];
    for (var i = 0; i < m.length; i++) lines.push(m[i].map(csvCell).join(','));
    return '\uFEFF' + lines.join('\r\n') + '\r\n';
  }

  /* ZIP (무압축 저장 방식) */
  var CRC_TABLE = (function () {
    var table = new Uint32Array(256), c, n, k;
    for (n = 0; n < 256; n++) {
      c = n;
      for (k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(u8) {
    var c = 0xFFFFFFFF;
    for (var i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function utf8Encode(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
    var out = [], i = 0, c;
    for (; i < str.length; i++) {
      c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 63));
      else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < str.length) {
        var c2 = str.charCodeAt(++i);
        var cp = 0x10000 + ((c - 0xD800) << 10) + (c2 - 0xDC00);
        out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
      } else out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
  }

  function zipStore(files) {
    /* files: [{name, data(Uint8Array)}] */
    var chunks = [], central = [], offset = 0, i;
    var now = new Date();
    var dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((now.getSeconds() / 2) & 31);
    var dosDate = (((now.getFullYear() - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);

    function u16(v) { return [v & 255, (v >> 8) & 255]; }
    function u32(v) { return [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]; }

    for (i = 0; i < files.length; i++) {
      var f = files[i];
      var nameBytes = utf8Encode(f.name);
      var crc = crc32(f.data);
      var local = [].concat(
        u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(dosTime), u16(dosDate),
        u32(crc), u32(f.data.length), u32(f.data.length), u16(nameBytes.length), u16(0)
      );
      chunks.push(new Uint8Array(local), nameBytes, f.data);
      central.push({ name: nameBytes, crc: crc, size: f.data.length, offset: offset, time: dosTime, date: dosDate });
      offset += local.length + nameBytes.length + f.data.length;
    }
    var centralStart = offset, centralSize = 0;
    for (i = 0; i < central.length; i++) {
      var c = central[i];
      var rec = [].concat(
        u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(c.time), u16(c.date),
        u32(c.crc), u32(c.size), u32(c.size), u16(c.name.length), u16(0), u16(0), u16(0), u16(0),
        u32(0), u32(c.offset)
      );
      chunks.push(new Uint8Array(rec), c.name);
      centralSize += rec.length + c.name.length;
    }
    chunks.push(new Uint8Array([].concat(
      u32(0x06054b50), u16(0), u16(0), u16(central.length), u16(central.length),
      u32(centralSize), u32(centralStart), u16(0)
    )));

    var total = 0;
    for (i = 0; i < chunks.length; i++) total += chunks[i].length;
    var out = new Uint8Array(total), pos = 0;
    for (i = 0; i < chunks.length; i++) { out.set(chunks[i], pos); pos += chunks[i].length; }
    return out;
  }

  function xmlEsc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
  }

  function colName(idx) {
    var s = '';
    idx = idx + 1;
    while (idx > 0) {
      var m = (idx - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      idx = Math.floor((idx - 1) / 26);
    }
    return s;
  }

  function sheetCell(ref, value, isHeader) {
    if (value === '' || value === null || value === undefined) {
      return '<c r="' + ref + '"' + (isHeader ? ' s="2"' : '') + '/>';
    }
    if (!isHeader && typeof value === 'number' && isFinite(value)) {
      return '<c r="' + ref + '" s="1"><v>' + value + '</v></c>';
    }
    var text = isHeader ? String(value) : String(value);
    return '<c r="' + ref + '"' + (isHeader ? ' s="2"' : '') + ' t="inlineStr"><is><t xml:space="preserve">' + xmlEsc(text) + '</t></is></c>';
  }

  function buildXlsx(matrix, sheetName) {
    var name = (sheetName || '변환결과').replace(/[\\\/\?\*\[\]:]/g, ' ').slice(0, 31) || '변환결과';
    var rowsXml = [], r, c;
    for (r = 0; r < matrix.length; r++) {
      var cellsXml = [];
      for (c = 0; c < matrix[r].length; c++) {
        cellsXml.push(sheetCell(colName(c) + (r + 1), matrix[r][c], r === 0));
      }
      rowsXml.push('<row r="' + (r + 1) + '">' + cellsXml.join('') + '</row>');
    }
    var lastCol = colName(Math.max(0, (matrix[0] || ['']).length - 1));

    var files = [];
    files.push({
      name: '[Content_Types].xml',
      data: utf8Encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        '</Types>')
    });
    files.push({
      name: '_rels/.rels',
      data: utf8Encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>')
    });
    files.push({
      name: 'xl/workbook.xml',
      data: utf8Encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="' + xmlEsc(name) + '" sheetId="1" r:id="rId1"/></sheets></workbook>')
    });
    files.push({
      name: 'xl/_rels/workbook.xml.rels',
      data: utf8Encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '</Relationships>')
    });
    files.push({
      name: 'xl/styles.xml',
      data: utf8Encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<fonts count="2"><font><sz val="11"/><name val="맑은 고딕"/></font>' +
        '<font><b/><sz val="11"/><name val="맑은 고딕"/></font></fonts>' +
        '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
        '<borders count="1"><border/></borders>' +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        '<cellXfs count="3">' +
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
        '<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
        '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
        '</cellXfs>' +
        '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
        '</styleSheet>')
    });
    files.push({
      name: 'xl/worksheets/sheet1.xml',
      data: utf8Encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
        '<cols><col min="1" max="1" width="14"/><col min="2" max="2" width="34"/><col min="3" max="3" width="14"/><col min="4" max="' + (matrix[0] ? matrix[0].length : 4) + '" width="18"/></cols>' +
        '<sheetData>' + rowsXml.join('') + '</sheetData>' +
        '<autoFilter ref="A1:' + lastCol + Math.max(1, matrix.length) + '"/>' +
        '</worksheet>')
    });
    return zipStore(files);
  }

  /* ==========================================================
   * 9. 내보내기
   * ========================================================== */
  function summarize(table) {
    var sum = 0, count = 0, dates = [], i;
    var amountIdx = table.amountIdx, dateIdx = table.dateIdx;
    for (i = 0; i < table.rows.length; i++) {
      var row = table.rows[i];
      var v = amountIdx >= 0 ? row[amountIdx] : null;
      if (v !== null && v !== undefined && v !== '' && isFinite(Number(v))) { sum += Number(v); count++; }
      var d = dateIdx >= 0 ? row[dateIdx] : null;
      if (d) dates.push(String(d));
    }
    dates.sort();
    return {
      rowCount: table.rows.length,
      amountCount: count,
      total: sum,
      minDate: dates.length ? dates[0] : '',
      maxDate: dates.length ? dates[dates.length - 1] : '',
      amountName: amountIdx >= 0 ? table.columns[amountIdx].name : ''
    };
  }

  var api = {
    inflate: flateDecode,
    extractText: extractText,
    buildTable: buildTable,
    parsePastedText: parsePastedText,
    parseLooseLine: parseLooseLine,
    parseAmount: parseAmount,
    normDate: normDate,
    toCsv: toCsv,
    tableMatrix: tableMatrix,
    buildXlsx: buildXlsx,
    zipStore: zipStore,
    crc32: crc32,
    summarize: summarize,
    version: '1.0.0'
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.LocalPDF = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
