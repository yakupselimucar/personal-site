/**
 * Koşucunun iskeleti ve zaman çizelgesi.
 *
 * Neden CPU'da? Eklem noktaları kare başına yalnızca 18 vektör; bunları
 * burada hesaplayıp shader'a `uniform` olarak veriyoruz. Şekli (kapsül
 * birleşimi) GPU çiziyor. Böylece yürüyüş döngüsünü ayarlamak shader'ı
 * yeniden derlemeden, düz JS ile yapılabiliyor.
 *
 * Koordinatlar: +x sağ, +y yukarı, +z ufka doğru (kameradan uzaklaşma).
 * Eklem sırası (shader'daki u_j[] ile birebir aynı):
 *   0 leğen   1 göğüs   2 baş     3 kapüşon
 *   4 omuz-sol 5 omuz-sağ 6 dirsek-sol 7 dirsek-sağ 8 el-sol 9 el-sağ
 *   10 kalça-sol 11 kalça-sağ 12 diz-sol 13 diz-sağ
 *   14 bilek-sol 15 bilek-sağ 16 parmak-sol 17 parmak-sağ
 */
(function (global) {
  'use strict';

  const THIGH = 0.46;
  const SHIN = 0.46;
  const UPPER_ARM = 0.30;
  const FOREARM = 0.27;
  const TORSO = 0.54;
  const FOOT = 0.17;

  const clamp01 = (x) => Math.min(1, Math.max(0, x));
  const smoothstep = (a, b, x) => {
    const t = clamp01((x - a) / (b - a));
    return t * t * (3 - 2 * t);
  };

  const TAU = Math.PI * 2;
  const LEG = THIGH + SHIN;
  const lerp = (a, b, k) => a + (b - a) * k;
  // Yumuşak minimum (polinom smin): sert Math.min leğende köşeli bir
  // "takılma" üretirdi; bu, iki sınır yakınken bile türevi sürekli tutar.
  const smin = (a, b, k) => {
    const h = clamp01(0.5 + (0.5 * (b - a)) / k);
    return lerp(b, a, h) - k * h * (1 - h);
  };

  // --- Yürüyüş ayarları (tümü metre / radyan / döngü oranı) ----------------
  // Döngü oranı u: 0 = o bacağın topuk vuruşu, 1 = bir sonraki topuk vuruşu.
  // Sağ bacak solun yarım döngü gerisinde: aradaki %10'luk örtüşmeler çift
  // destek evreleri olur (stance %60, swing %40).
  const GAIT = {
    duty: 0.60,          // stance oranı (ayak yerde)
    flatAt: 0.10,        // topuk vuruşu -> ayak tabanı yere oturdu
    heelOffAt: 0.32,     // topuk kalkar, ayak parmak ucunda döner
    // Topuk vuruşunda bileğin leğenden önde olduğu mesafe. Adım boyu stride
    // ile sabit (0.8 m); bu değer yalnızca adımı öne/arkaya kaydırır ve çift
    // destekte öndeki ile arkadaki bacağın erişimini dengeler.
    heelReach: 0.32,
    halfWidth: 0.085,    // yürürken bileklerin orta hattan uzaklığı
    toeOut: 0.08,        // ayak ucunun dışa açısı (rad)
    ankleY: 0.075,       // yere basan bileğin yüksekliği (ayak kapsülü r0.055)
    pitchFlat: 0.10,     // düz ayakta bilek->parmak aşağı eğimi (parmak y≈0.058)
    pitchStrike: -0.24,  // topuk vuruşunda burun yukarı
    // Parmaktan itişte topuk yukarı. Büyük tutuldu: arkadaki bileği yükseltip
    // çift destekte leğenin çökmesini (ve öndeki dizin fazla bükülmesini) önler.
    pitchToeOff: 1.0,
    pitchSwing: 0.0,     // swing ortasında ayak hafif burun yukarı (takılmasın)
    swingLift: 0.018,    // swing'de bileğe eklenen ek kalkış (diz ~59° bükülür)
    hipHeight: 0.952,    // kalça hattının ortalama yüksekliği (yürürken)
    bob: 0.014,          // dikey salınım genliği (gerçekleşen tepe-tepe ≈ 2.6 cm, döngüde 2 kez)
    sway: 0.028,         // yanal leğen kayması (stance bacağa doğru)
    pelvisYaw: 0.28,     // leğen dönüşü (rad) -> kalçalar ±0.028 z; öndeki bacağın erişimini artırır
    pelvisList: 0.010,   // swing tarafı kalça düşüşü (m)
    lean: 0.05,          // gövdenin öne eğimi (düşünceli duruş)
    leanWalk: 0.012,     // yürürken eklenen ek eğim
    chestYaw: 0.17,      // omuz karşı-dönüşü (rad) -> omuzlar ±0.035 z
    chestCounter: 0.55,  // göğüs leğen kaymasının ne kadarını geri alır
    armFwd: 0.34,        // üst kolun öne salınımı (rad)
    armBack: 0.28,       // üst kolun arkaya salınımı (rad)
    armLag: 0.04,        // kol salınımının bacağa göre gecikmesi (döngü oranı)
    elbowBase: 0.24,     // dirseğin hep korunan bükümü (~14°)
    elbowFwd: 0.14,      // öne salınımda ek büküm
    armOut: 0.10,        // üst kolun yana açılması (dirsek x ≈ ±0.235)
    foreIn: 0.02,        // ön kolun içe dönmesi (el x ≈ ±0.23)
    rightArm: 0.92,      // sağ kol biraz daha tembel: doğal asimetri
  };
  const IDLE = {
    halfWidth: 0.10,     // ayakta ayaklar ~0.20 m aralıklı
    ankleZ: -0.04,       // ayak tabanının ortası leğenin altında kalsın
    hipHeight: 0.995,    // istenen; erişim sınırıyla ~0.98'e iner (diz ~18°, gevşek)
  };
  const SHOULDER_W = 0.205;
  const HIP_W = 0.10;
  const PELVIS_UP = 0.06; // kalça hattından leğen eklemine (gövde ekseninde)
  const LEG_REACH = LEG * 0.998; // tam kilitli diz IK'yi titretir; az pay bırak

  /**
   * Tek bir bacağın, kendi döngü oranında (u) yürürken bilek hedefini verir.
   * Dönen z leğene göre görelidir. Stance boyunca z, vücudun ilerlediği hızla
   * (stride * u) azalır: böylece dünya uzayında ayak sabit kalır, kaymaz.
   * @returns {{z:number, y:number, p:number}} p = ayak eğimi (aşağı +)
   */
  function gaitAnkle(u, stride, res) {
    const G = GAIT;
    if (u < G.duty) {
      // Topuk vuruşu -> taban oturması: bilek (topuk) pivot; ayak burnu iner.
      // Taban düz: bilek de parmak da sabit. Topuk kalkışı: parmak pivot,
      // bilek parmak etrafında döner, yükselir ve öne gelir.
      let p = G.pitchFlat;
      let dz = 0;
      let dy = 0;
      if (u < G.flatAt) {
        p = lerp(G.pitchStrike, G.pitchFlat, smoothstep(0, G.flatAt, u));
      } else if (u > G.heelOffAt) {
        p = lerp(G.pitchFlat, G.pitchToeOff, smoothstep(G.heelOffAt, G.duty, u));
        dz = FOOT * (Math.cos(G.pitchFlat) - Math.cos(p));
        dy = FOOT * (Math.sin(p) - Math.sin(G.pitchFlat));
      }
      res.z = G.heelReach - stride * u + dz;
      res.y = G.ankleY + dy;
      res.p = p;
      return res;
    }
    // Swing: ayak dünya uzayında parmak-kalkışı noktasından bir sonraki topuk
    // vuruşu noktasına taşınır; göreli z bundan vücudun o sırada katettiği yolu
    // çıkararak bulunur. Kolaylaştırma (ease) başta hızlı, sonda yumuşak:
    // saf smoothstep ayağı swing başında fazla geride bırakıp leğeni aşağı
    // çekiyordu; ayak gerçekte parmaktan kalkarken zaten öne hareketlidir.
    const w = (u - G.duty) / (1 - G.duty);
    const pTo = G.pitchToeOff;
    const zTo = G.heelReach - stride * G.duty + FOOT * (Math.cos(G.pitchFlat) - Math.cos(pTo));
    const yTo = G.ankleY + FOOT * (Math.sin(pTo) - Math.sin(G.pitchFlat));
    const travel = G.heelReach + stride * (1 - G.duty) - zTo;
    const e = 0.6 * smoothstep(0, 1, w) + 0.4 * (1 - (1 - w) * (1 - w));
    // Kalkış tepesi swing'in ilk yarısında (diz bükülüp ayak arkada yükselir).
    const bump = Math.sin(Math.PI * Math.pow(w, 0.8));
    res.z = zTo + travel * e - stride * (1 - G.duty) * w;
    res.y = lerp(yTo, G.ankleY, e) + G.swingLift * bump;
    res.p = pTo
      + (G.pitchSwing - pTo) * smoothstep(0, 0.45, w)
      + (G.pitchStrike - G.pitchSwing) * smoothstep(0.45, 1, w);
    return res;
  }

  /**
   * İki kemikli bacak IK'si: kalça ve bilek verildiğinde dizi bulur.
   * Uyluk ve kaval eşit (0.46) olduğundan diz, kalça-bilek doğrusunun ortasından
   * dik yönde h kadar öndedir. Bilek erişilemezse erişim sınırına çekilir
   * (segment boyları asla değişmesin diye). Sonuç `leg` içine yazılır.
   */
  function solveLeg(hx, hy, hz, ax, ay, az, side, leg) {
    let dx = ax - hx;
    let dy = ay - hy;
    let dz = az - hz;
    let d = Math.hypot(dx, dy, dz);
    if (d > LEG_REACH) {
      const k = LEG_REACH / d;
      dx *= k; dy *= k; dz *= k;
      d = LEG_REACH;
    }
    const ux = dx / d;
    const uy = dy / d;
    const uz = dz / d;
    // Diz hep öne (ve çok az dışa) bakar: pole yönünün bacak eksenine dik bileşeni.
    const pole = side * 0.08;
    const dot = pole * ux + uz;
    let px = pole - ux * dot;
    let py = -uy * dot;
    let pz = 1 - uz * dot;
    const pl = Math.hypot(px, py, pz) || 1;
    px /= pl; py /= pl; pz /= pl;
    const half = d * 0.5;
    const h = Math.sqrt(Math.max(0, THIGH * THIGH - half * half));
    leg.kx = hx + ux * half + px * h;
    leg.ky = hy + uy * half + py * h;
    leg.kz = hz + uz * half + pz * h;
    leg.ax = hx + dx;
    leg.ay = hy + dy;
    leg.az = hz + dz;
  }

  // Kare başına çöp üretmemek için tekrar kullanılan geçici nesneler.
  const footTmp = { z: 0, y: 0, p: 0 };
  const legTmp = { kx: 0, ky: 0, kz: 0, ax: 0, ay: 0, az: 0 };
  const feet = [
    { x: 0, y: 0, z: 0, p: 0, hx: 0, hy: 0, hz: 0 },
    { x: 0, y: 0, z: 0, p: 0, hx: 0, hy: 0, hz: 0 },
  ];

  /**
   * Bir yürüyüş evresindeki iskeleti hesaplar.
   * Sakin, düşünceli bir yürüyüş: ayaklar phase'ten türetilen hedeflere basar
   * (kaymaz), leğen yüksekliği basan bacağın erişiminden çıkar, dizler IK ile
   * bulunur; gövde/omuz/kol bu temelin üstüne karşı-dönüşle eklenir.
   * @param {Float32Array} out  54 elemanlı (18 eklem * xyz) çıktı tamponu
   * @param {number} z          Figürün dünya z konumu (ayak hizası)
   * @param {number} phase      Yürüyüş evresi (radyan; 2π = bir tam döngü = stride)
   * @param {number} walk       0 = ayakta dur, 1 = tam yürüyüş
   * @param {number} t          Saniye (nefes ve ağırlık aktarımı için)
   */
  function computePose(out, z, phase, walk, t) {
    const set = (i, x, y, zz) => {
      out[i * 3] = x;
      out[i * 3 + 1] = y;
      out[i * 3 + 2] = zz;
    };
    const G = GAIT;
    const w = clamp01(Number.isFinite(walk) ? walk : 0);
    const ph = Number.isFinite(phase) ? phase : 0;
    const tt = Number.isFinite(t) ? t : 0;
    const stride = TIMELINE.stride;

    const cyc = ph / TAU;
    const uL = cyc - Math.floor(cyc);
    const uR = (uL + 0.5) % 1;
    const us = [uL, uR];

    // --- Leğen ---------------------------------------------------------------
    // Yanal kayma stance bacağa doğru (sol stance ortası u=0.3). Ayakta iken
    // t'ye bağlı çok yavaş bir ağırlık aktarımı: ayaklar yerinde, kalça gezer.
    const idlePx = 0.012 * Math.sin(tt * 0.42) + 0.005 * Math.sin(tt * 0.23 + 1.0);
    const walkPx = -G.sway * Math.cos(TAU * (uL - 0.30));
    const px = lerp(idlePx, walkPx, w);
    // Dikey: stance ortasında tepe, çift destekte dip (döngüde iki kez).
    const idleY = IDLE.hipHeight + 0.002 * Math.sin(tt * 1.6);
    const walkY = G.hipHeight + G.bob * Math.cos(2 * TAU * (uL - 0.30));
    const wantY = lerp(idleY, walkY, w);
    // Leğen dönüşü: öndeki bacağın kalçası öne (sol topuk vuruşunda sol önde).
    const yaw = w * G.pelvisYaw * Math.cos(TAU * uL);
    // Swing tarafı kalça hafifçe düşer; ayakta ağırlık verilen taraf yükselir.
    const list = w * G.pelvisList * Math.cos(TAU * (uL - 0.30)) - (1 - w) * 0.5 * idlePx;
    const hipOff = (s) => {
      // s=-1 sol, +1 sağ. Sol: (-W cos, +list, +W sin) / sağ: ters.
      return [s * HIP_W * Math.cos(yaw), -s * list, -s * HIP_W * Math.sin(yaw)];
    };

    // --- Ayak hedefleri (dünya) ---------------------------------------------
    let pelvisY = wantY;
    for (let k = 0; k < 2; k++) {
      const s = k === 0 ? -1 : 1;
      const f = gaitAnkle(us[k], stride, footTmp);
      const foot = feet[k];
      foot.x = s * lerp(IDLE.halfWidth, G.halfWidth, w);
      foot.y = lerp(G.ankleY, f.y, w);
      foot.z = z + lerp(IDLE.ankleZ, f.z, w);
      foot.p = lerp(G.pitchFlat, f.p, w);
      const [ox, oy, oz] = hipOff(s);
      foot.hx = px + ox;
      foot.hy = oy;
      foot.hz = z + oz;
      // Bu bacağın bileğe uzanabilmesi için leğenin çıkabileceği en yüksek yer.
      const dx = foot.x - foot.hx;
      const dz = foot.z - foot.hz;
      const reach = foot.y + Math.sqrt(Math.max(0, LEG_REACH * LEG_REACH - dx * dx - dz * dz)) - oy;
      pelvisY = smin(pelvisY, reach - 0.002, 0.015);
    }

    // --- Bacaklar (IK) ------------------------------------------------------
    for (let k = 0; k < 2; k++) {
      const s = k === 0 ? -1 : 1;
      const foot = feet[k];
      const hy = pelvisY + foot.hy;
      solveLeg(foot.hx, hy, foot.hz, foot.x, foot.y, foot.z, s, legTmp);
      // Ayak: eğim p kadar aşağı, toeOut kadar dışa; boy her zaman FOOT.
      const cp = Math.cos(foot.p);
      const tx = legTmp.ax + FOOT * s * Math.sin(G.toeOut) * cp;
      const ty = legTmp.ay - FOOT * Math.sin(foot.p);
      const tz = legTmp.az + FOOT * Math.cos(G.toeOut) * cp;
      set(10 + k, foot.hx, hy, foot.hz);
      set(12 + k, legTmp.kx, legTmp.ky, legTmp.kz);
      set(14 + k, legTmp.ax, legTmp.ay, legTmp.az);
      set(16 + k, tx, ty, tz);
    }

    // --- Gövde ---------------------------------------------------------------
    // Göğüs leğen kaymasının bir kısmını geri alır (yanal eğilim) ki omuzlar
    // ve baş daha sakin kalsın. Eğim açılarla kurulur: gövde boyu sabit.
    const breathe = 0.005 * Math.sin(tt * 1.6) * (1 - w);
    const lean = G.lean + G.leanWalk * w + breathe;
    const roll = Math.asin(Math.max(-0.2, Math.min(0.2, (-G.chestCounter * (px - idlePx * (1 - w))) / TORSO)));
    const dX = Math.sin(roll);
    const dY = Math.cos(lean) * Math.cos(roll);
    const dZ = Math.sin(lean) * Math.cos(roll);
    const cx = px + dX * TORSO;
    const cy = pelvisY + dY * TORSO;
    const cz = z + dZ * TORSO;
    set(0, px + dX * PELVIS_UP, pelvisY + dY * PELVIS_UP, z + dZ * PELVIS_UP);
    set(1, cx, cy, cz);

    // Baş: göğsün salınımını yarı yarıya sönümler, hafif önde ve eğik.
    const headX = lerp(cx, idlePx * 0.5 * (1 - w), 0.45);
    const headY = cy + 0.19 - 0.004 * w * Math.cos(2 * TAU * (uL - 0.30));
    const headZ = cz + 0.03 + 0.01 * w;
    set(2, headX, headY, headZ);
    set(3, headX, headY + 0.02, headZ - 0.03);

    // --- Omuzlar ve kollar ------------------------------------------------------
    // Omuz hattı leğenin tersine döner: sol topuk vuruşunda sağ omuz önde.
    const chestYaw = w * G.chestYaw * Math.cos(TAU * (uL - G.armLag));
    const shY = cy - 0.05 + 0.003 * Math.sin(tt * 1.6) * (1 - w);
    for (let k = 0; k < 2; k++) {
      const s = k === 0 ? -1 : 1;
      const shX = cx + s * SHOULDER_W * Math.cos(chestYaw);
      const shZ = cz + s * SHOULDER_W * Math.sin(chestYaw);

      // Kol karşı bacakla birlikte salınır: sol kol, sağ bacak öndeyken önde.
      const c = Math.cos(TAU * (us[1 - k] - G.armLag));
      const gain = k === 0 ? 1 : G.rightArm;
      // c*(A0 + A1*c): öne armFwd, arkaya armBack; türevi sürekli.
      const A0 = 0.5 * (G.armFwd + G.armBack);
      const A1 = 0.5 * (G.armFwd - G.armBack);
      const idleArm = 0.03 + 0.01 * Math.sin(tt * 0.5 + k * 2.1);
      const alpha = lerp(idleArm, 0.02 + gain * c * (A0 + A1 * c), w);
      const bend = G.elbowBase + (k === 0 ? 0 : 0.04) + w * G.elbowFwd * (0.5 + 0.5 * c);
      const beta = alpha + bend;

      const sa = Math.sin(G.armOut);
      const ca = Math.cos(G.armOut);
      const elX = shX + s * UPPER_ARM * sa;
      const elY = shY - UPPER_ARM * ca * Math.cos(alpha);
      const elZ = shZ + UPPER_ARM * ca * Math.sin(alpha);
      const sf = Math.sin(G.foreIn);
      const cf = Math.cos(G.foreIn);
      const haX = elX - s * FOREARM * sf;
      const haY = elY - FOREARM * cf * Math.cos(beta);
      const haZ = elZ + FOREARM * cf * Math.sin(beta);

      set(4 + k, shX, shY, shZ);
      set(6 + k, elX, elY, elZ);
      set(8 + k, haX, haY, haZ);
    }
    return out;
  }

  /**
   * Zaman çizelgesi: t (sn) -> yürüyen figürün durumu.
   * Tüm "ayar düğmeleri" burada; sahnenin temposu için tek yer.
   */
  const TIMELINE = {
    fadeIn: 2.0,        // karanlıktan açılış
    standUntil: 2.0,    // yürümeden önce hareketsiz bekleme
    walkRamp: 1.6,      // ayakta -> yürüyüş hız geçişi
    startDistance: 8.5, // kameraya ilk uzaklık (m)
    speed: 1.45,        // yürüyüş hızı (m/s) — sakin, düşünceli tempo
    stride: 1.3,        // bir tam adım döngüsü = iki adım (m)
    cameraFollow: 0.30, // kameranın figürü yavaşça takip hızı (m/s)
    vanishFrom: 13,     // çözülme başlangıç uzaklığı (m, kameraya göre)
    vanishTo: 27,       // tamamen kaybolma uzaklığı (m)
    uiAt: 9.0,          // arayüz kartının belirmeye başladığı an
    endAt: 19.5,        // sahne "bitti" sayılır
  };

  /** Kameranın yola doğru yavaş ilerleyişi (m). Kardan adamın yerleşimi de bunu kullanır. */
  function cameraZ(t) {
    return TIMELINE.cameraFollow * t * smoothstep(0, 4, t);
  }

  function stateAt(t) {
    const T = TIMELINE;
    const tau = Math.max(0, t - T.standUntil);
    const walk = smoothstep(0, T.walkRamp, tau);

    // Hız = speed * smoothstep(τ/R). Mesafe = integrali (kapalı formda).
    const R = T.walkRamp;
    const u = Math.min(tau / R, 1);
    const ramped = R * (u * u * u - 0.5 * u * u * u * u);
    const distance = T.speed * (ramped + Math.max(0, tau - R));
    const z = T.startDistance + distance;

    const camZ = cameraZ(t);
    const rel = z - camZ;
    const alpha = 1 - smoothstep(T.vanishFrom, T.vanishTo, rel);
    const fade = smoothstep(0, T.fadeIn, t);

    // Evre mesafeden türer: ayaklar zeminde kaymaz, hız değişse de adım tutarlı kalır.
    const phase = (2 * Math.PI * distance) / T.stride;
    return { z, camZ, walk, alpha, fade, phase, rel };
  }

  global.Runner = { computePose, stateAt, cameraZ, TIMELINE, JOINT_COUNT: 18 };
})(window);
