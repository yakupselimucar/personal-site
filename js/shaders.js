/**
 * GLSL kaynakları.
 *
 * İki geçişli boru hattı:
 *   1) SCENE_FS  -> cols x rows boyutunda küçük bir dokuya "gerçek" 3B sahneyi
 *                   çizer (her piksel = bir ASCII hücresi). Sahne tamamen prosedürel:
 *                   yol, ağaçlar, dağlar, gökyüzü (güneş, ay, bulut), dört mevsim, kar, kardan adam ve yürüyen figür.
 *   2) ASCII_FS  -> o dokudaki her hücreyi parlaklığa göre bir karaktere çevirip
 *                   ekranda tam çözünürlükte çizer.
 *
 * Neden GPU? Figür bir SDF (imzalı mesafe alanı) ile ışın izlenerek çiziliyor;
 * bu CPU'da kare başına milyonlarca işlem eder, GPU'da ise birkaç yüz mikrosaniye.
 */
(function (global) {
  'use strict';

  const VERTEX = `#version 300 es
  void main() {
    // Tek üçgenle tam ekran: tampon/attribute gerekmez.
    vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
    gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
  }`;

  const SCENE_FS = `#version 300 es
  precision highp float;

  uniform vec2  u_grid;          // cols, rows
  uniform float u_cellAspect;    // hücre genişliği / yüksekliği (piksel)
  uniform float u_time;
  uniform vec3  u_cam;
  uniform float u_fade;          // 0..1 genel açılış
  uniform vec3  u_j[18];         // figürün eklem noktaları (dünya uzayı)
  uniform float u_runnerAlpha;   // 0..1, uzaklaştıkça çözülür
  uniform float u_runnerZ;

  // Dünya durumu (js/world.js)
  uniform vec3  u_amber;         // aydınlanan yüzeylerin rengi: gün batımı amberi / öğle / ay mavisi
  uniform vec3  u_haze;          // ufuk/sis rengi (parlaklığıyla birlikte)
  uniform vec4  u_season;        // mevsim ağırlıkları: sonbahar, kış, ilkbahar, yaz (toplamı 1)
  uniform float u_night;         // 0 gündüz/gün batımı .. 1 gece
  uniform float u_day;           // 0 .. 1 parlak gündüz
  uniform float u_twilight;      // gün batımı / şafak kızıllığı
  uniform float u_cover;         // zemindeki kar örtüsü
  uniform float u_snowFall;      // kar yağışı yoğunluğu
  uniform float u_sunRel;        // güneşin dağ sırtına göre yüksekliği
  uniform float u_moonRel;       // ayın dağ sırtına göre yüksekliği
  uniform float u_cycleT;        // döngü içindeki saniye (bulut kümelerinin yolu için)
  uniform vec2  u_snowman;       // kardan adamın z konumu ve ölçeği (0 = yok)

  out vec4 outColor;

  // ---- Kamera / sahne sabitleri ------------------------------------------
  // Kamera yoldan ~4 m yukarıda. Lens kaydırmalı: dikeyler eğilmez, yol
  // ekranın ortasındaki kaybolma noktasına akar.
  const float F       = 1.9;     // odak uzaklığı
  const float VP_Y    = 0.16;    // kaybolma noktasının ekran y'si (-1..1)
  const float ROAD_W  = 3.6;     // yolun yarı genişliği (m)
  const float A_SUN   = 0.16;    // güneşin yatay konumu (≈ rd.x / rd.z)
  const float A_MOON  = -0.30;   // ayın yatay konumu
  const float SNOWMAN_X = 5.4;   // kardan adamın yoldan uzaklığı (sağ banket)

  #define AMBER u_amber
  #define HAZE  u_haze
  #define LIGHT gLight
  #define W_AUT u_season.x
  #define W_WIN u_season.y
  #define W_SPR u_season.z
  #define W_SUM u_season.w

  // main() başında doldurulan global değerler (ışık yönü, güneş/ay konumu, yaprak tonu).
  vec3  gLight;
  float gLightA;
  float gLightStr;
  vec2  gSun;
  vec2  gMoon;
  vec3  gLeafTint;

  // ---- Yardımcılar --------------------------------------------------------
  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  float noise2(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash21(i), hash21(i + vec2(1, 0)), f.x),
               mix(hash21(i + vec2(0, 1)), hash21(i + vec2(1, 1)), f.x), f.y);
  }

  // lod: 0 = yalnız kaba oktavlar (uzakta kırpışmayı önler), 1 = tüm detay.
  float fbm(vec2 p, float lod) {
    float s = 0.5 * noise2(p);                    p = p * 2.03 + 11.7;
    s += 0.25 * noise2(p);                        p = p * 2.03 + 5.3;
    s += 0.125 * noise2(p) * lod;                 p = p * 2.03 + 2.9;
    s += 0.0625 * noise2(p) * lod;
    return s / (0.75 + 0.1875 * lod);
  }

  float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
  float sq(float x) { return x * x; }

  // Yolun ucundaki ışık: sis rengi ortada daha parlak.
  vec3 hazeColor(vec3 rd) {
    return HAZE * (0.30 + 0.80 * exp(-rd.x * rd.x * 16.0));
  }

  // ---- Dağ silsilesinin profili -------------------------------------------
  // Bilerek sade: yalnız kaba oktavlar, birkaç geniş ve yumuşak zirve.
  float ridgeH(float a) {
    float tri = 1.0 - abs(2.0 * noise2(vec2(a * 4.6 + 3.0, 1.0)) - 1.0);   // sivri zirveler
    float broad = fbm(vec2(a * 1.8 + 1.0, 2.0), 0.0);                       // geniş yükselti
    return 0.080 + 0.22 * pow(tri, 1.4) * (0.55 + 0.9 * broad);
  }

  // ---- Bulutlar -----------------------------------------------------------
  // Gökyüzüne yatay bir düzlem gibi izdüşürülür: ufka doğru sıkışırlar (perspektif).
  // İki büyük "küme" bilerek güneşin ve ayın önünden geçecek şekilde yürütülür.
  float cloudDensity(float a, float e) {
    float el = max(e, 0.015);
    vec2 uv = vec2(a / (el + 0.10), 1.0 / (el + 0.10)) * 0.55;
    uv.x -= u_time * 0.035;                                   // rüzgâr soldan sağa
    float f = fbm(uv * vec2(1.0, 1.7), 1.0);
    float d = smoothstep(0.52 - 0.07 * W_WIN + 0.05 * W_SUM, 0.76, f) * (1.0 - exp(-e * 24.0));

    float rag = fbm(vec2(a * 5.0, e * 18.0) + 3.0, 1.0);
    float b1 = exp(-sq((a - (-1.1 + 0.07 * u_cycleT)) / 0.34) - sq((e - (gSun.y + 0.015)) / 0.075));
    float b2 = exp(-sq((a - (0.05 * u_cycleT - 2.95)) / 0.30) - sq((e - (gMoon.y + 0.01)) / 0.085));
    float banks = (b1 + b2) * smoothstep(0.30, 0.65, rag + 0.35 * (b1 + b2));
    return clamp(d + banks * 1.4, 0.0, 1.0);
  }

  // ---- Gökyüzü: gün batımı, gece, şafak, gündüz; yıldız, güneş, ay, bulut ----
  vec3 skyColor(vec3 rd) {
    float a = rd.x / max(rd.z, 0.2);
    float e = max(rd.y, 0.0);
    float horiz = exp(-e * 5.0);

    vec3 zen = mix(mix(vec3(0.040, 0.050, 0.120), vec3(0.004, 0.009, 0.030), u_night),
                   vec3(0.10, 0.30, 0.72), u_day);
    vec3 mid = mix(mix(vec3(0.34, 0.13, 0.12), vec3(0.018, 0.035, 0.090), u_night),
                   vec3(0.55, 0.74, 0.95), u_day);
    vec3 col = mix(zen, mid, exp(-e * 3.2));

    // Gün batımı/şafak bandı: güneşin bulunduğu yerde daha parlak ve turuncu.
    float sunNear = exp(-sq(a - gSun.x) * 7.0);
    col += vec3(1.0, 0.52, 0.18) * horiz * u_twilight * (0.22 + 0.80 * sunNear) * 0.55;
    col += HAZE * horiz * 0.16;

    float cloud = cloudDensity(a, e);

    // Yıldızlar
    vec2 sc = floor(vec2(a * 150.0, e * 95.0));
    float hs = hash21(sc);
    float star = step(0.992, hs) * (0.5 + 0.5 * sin(u_time * (2.0 + hs * 5.0) + hs * 60.0))
               * smoothstep(0.03, 0.25, e);
    col += vec3(0.80, 0.88, 1.0) * star * u_night * (1.0 - cloud) * 0.85;

    // Güneş: disk + hale. Bulutlar önünden geçince söner.
    float ds = length(vec2(a - gSun.x, e - gSun.y));
    float sunDisk = 1.0 - smoothstep(0.026, 0.034, ds);
    col += vec3(1.0, 0.82, 0.50) * (sunDisk * 2.6 + exp(-ds * 9.0) * 0.30 + exp(-ds * ds * 380.0) * 0.8)
         * (1.0 - cloud * 0.92);

    // Ay: disk (kraterli) + soğuk hale.
    float dm = length(vec2(a - gMoon.x, e - gMoon.y));
    float moonDisk = 1.0 - smoothstep(0.030, 0.037, dm);
    float crater = noise2((vec2(a, e) - gMoon) * 230.0) * 0.40;
    float moonK = (0.35 + 0.65 * u_night) * (1.0 - u_day);
    col += vec3(0.86, 0.93, 1.0) * (moonDisk * (1.55 - crater) + exp(-dm * 9.0) * 0.32) * moonK
         * (1.0 - cloud * 0.92);

    // Bulut rengi: gölgede koyu, gün batımında altın/pembe, gece gümüş, gündüz beyaz.
    float sl = exp(-ds * ds * 5.0) * u_twilight;
    float ml = exp(-dm * dm * 6.0) * moonK;
    vec3 shadowC = mix(mix(vec3(0.10, 0.07, 0.11), vec3(0.020, 0.030, 0.060), u_night),
                       vec3(0.50, 0.55, 0.68), u_day);
    vec3 cloudC = shadowC + vec3(1.0, 0.50, 0.30) * sl * 1.1 + vec3(0.45, 0.58, 0.85) * ml * 0.95
                + HAZE * horiz * 0.18 + vec3(0.50, 0.49, 0.47) * u_day;
    col = mix(col, cloudC, cloud * 0.88);
    return col * 0.80;
  }

  // ---- Dağlar -------------------------------------------------------------
  // Tek bir sade silsile: iki tonlu yamaçlar (ışığa bakan / bakmayan), tek kar
  // çizgisi, tabanda ufuk sisine yumuşak geçiş. Ayrıntı yok, okunaklı.
  vec3 mountains(vec3 rd, vec3 col) {
    float a = rd.x / max(rd.z, 0.2);
    float e = rd.y;
    float h = ridgeH(a);
    if (e >= h) return col;

    float level = e / h;
    float slope = (ridgeH(a + 0.004) - ridgeH(a - 0.004)) / 0.008;
    float facing = smoothstep(-0.20, 0.20, sign(a - gLightA) * slope);   // ışığa bakan yamaç

    vec3 rock = mix(mix(vec3(0.085, 0.092, 0.165), vec3(0.060, 0.075, 0.150), u_night),
                    vec3(0.20, 0.24, 0.34), u_day) * (0.55 + 0.75 * facing);
    vec3 litSnow = mix(mix(vec3(1.0, 0.80, 0.64), vec3(0.62, 0.76, 1.0), u_night), vec3(1.0, 0.98, 0.96), u_day);
    vec3 shdSnow = mix(mix(vec3(0.34, 0.40, 0.62), vec3(0.20, 0.28, 0.52), u_night), vec3(0.52, 0.60, 0.80), u_day);

    float snowLine = 0.50 + 0.22 * W_SUM + 0.08 * W_SPR;          // yazın kar çizgisi yükselir
    float snow = smoothstep(snowLine, snowLine + 0.07, level);
    vec3 snowCol = mix(shdSnow, litSnow, facing * (0.35 + 0.65 * gLightStr)) * (0.55 + 0.45 * facing)
                 * (1.0 + 0.45 * u_night);

    vec3 m = mix(rock, snowCol, snow);
    // Taban ufuk sisine karışır (dağın "altı" sade ve okunaklı kalır).
    m = mix(m, HAZE * 0.45, 0.06 + 0.50 * sq(sq(1.0 - level)));
    // Batan/doğan güneşin sırttaki ince altın çizgisi
    m += vec3(1.0, 0.66, 0.30) * smoothstep(0.93, 1.0, level) * u_twilight * 0.30;
    return m;
  }

  // ---- Figür (SDF) --------------------------------------------------------
  float sdCapsule(vec3 p, vec3 a, vec3 b, float r) {
    vec3 pa = p - a, ba = b - a;
    float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
    return length(pa - ba * h) - r;
  }

  float smin(float a, float b, float k) {
    float h = max(k - abs(a - b), 0.0) / k;
    return min(a, b) - h * h * k * 0.25;
  }

  float mapRunner(vec3 p) {
    float d = sdCapsule(p, u_j[0], u_j[1], 0.165);                        // gövde
    d = smin(d, sdCapsule(p, u_j[4], u_j[5], 0.075), 0.10);               // omuzlar
    d = smin(d, sdCapsule(p, u_j[1], u_j[2], 0.060), 0.08);               // boyun
    d = smin(d, length(p - u_j[2]) - 0.100, 0.05);                        // baş
    d = smin(d, length(p - u_j[3]) - 0.085, 0.06);                        // ense/saç
    d = smin(d, sdCapsule(p, u_j[10], u_j[11], 0.098), 0.08);             // leğen
    // Kollar
    d = smin(d, sdCapsule(p, u_j[4], u_j[6], 0.058), 0.05);
    d = smin(d, sdCapsule(p, u_j[5], u_j[7], 0.058), 0.05);
    d = smin(d, sdCapsule(p, u_j[6], u_j[8], 0.047), 0.04);
    d = smin(d, sdCapsule(p, u_j[7], u_j[9], 0.047), 0.04);
    d = smin(d, length(p - u_j[8]) - 0.048, 0.03);
    d = smin(d, length(p - u_j[9]) - 0.048, 0.03);
    // Bacaklar
    d = smin(d, sdCapsule(p, u_j[10], u_j[12], 0.090), 0.05);
    d = smin(d, sdCapsule(p, u_j[11], u_j[13], 0.090), 0.05);
    d = smin(d, sdCapsule(p, u_j[12], u_j[14], 0.066), 0.04);
    d = smin(d, sdCapsule(p, u_j[13], u_j[15], 0.066), 0.04);
    d = smin(d, sdCapsule(p, u_j[14], u_j[16], 0.055), 0.03);
    d = smin(d, sdCapsule(p, u_j[15], u_j[17], 0.055), 0.03);
    return d;
  }

  vec3 runnerNormal(vec3 p) {
    const vec2 e = vec2(0.012, -0.012);
    return normalize(e.xyy * mapRunner(p + e.xyy) + e.yyx * mapRunner(p + e.yyx) +
                     e.yxy * mapRunner(p + e.yxy) + e.xxx * mapRunner(p + e.xxx));
  }

  // Yumuşak gölge: zemindeki noktadan ışığa (güneş/ay) doğru ışın at, figüre ne
  // kadar yaklaştığına bak. Gölgenin şekli gerçekten figürden gelir.
  float figureShadow(vec3 p) {
    float dz = u_runnerZ - p.z;
    if (dz < 0.0 || dz > 14.0) return 1.0;
    float xh = p.x + LIGHT.x / LIGHT.z * dz;      // ışık yanlamasına eğikse gölge de kayar
    if (abs(xh) > 1.3) return 1.0;
    float res = 1.0;
    float t = 0.05;
    for (int i = 0; i < 30; i++) {
      float d = mapRunner(p + LIGHT * t);
      res = min(res, 5.0 * d / t);
      if (res < 0.002) break;
      t += clamp(d, 0.05, 0.5);
      if (t > 16.0) break;
    }
    return clamp(res, 0.0, 1.0);
  }

  // ---- Kardan adam (SDF) --------------------------------------------------
  // Yerel uzay: taban merkezde, y yukarı, yüz -z yönüne (kameraya) bakar.
  float sdCyl(vec3 p, float r, float h) {
    vec2 d = abs(vec2(length(p.xz), p.y)) - vec2(r, h);
    return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
  }

  // mat: 0 kar, 1 havuç, 2 kömür (göz/düğme), 3 şapka, 4 atkı, 5 dal (kol)
  float mapSnowman(vec3 p, out float mat) {
    float d = length(p - vec3(0.0, 0.50, 0.0)) - 0.52;
    d = smin(d, length(p - vec3(0.0, 1.28, 0.0)) - 0.38, 0.12);
    d = smin(d, length(p - vec3(0.0, 1.84, 0.0)) - 0.27, 0.09);
    mat = 0.0;
    float t = sdCapsule(p, vec3(0.0, 1.83, -0.22), vec3(0.0, 1.80, -0.50), 0.042);          // havuç burun
    if (t < d) { d = t; mat = 1.0; }
    t = min(length(p - vec3(-0.09, 1.92, -0.23)), length(p - vec3(0.09, 1.92, -0.23))) - 0.038;   // gözler
    if (t < d) { d = t; mat = 2.0; }
    t = min(length(p - vec3(0.0, 1.46, -0.35)) - 0.045,
        min(length(p - vec3(0.0, 1.28, -0.38)) - 0.045, length(p - vec3(0.0, 1.10, -0.37)) - 0.045));   // düğmeler
    if (t < d) { d = t; mat = 2.0; }
    t = min(sdCyl(p - vec3(0.0, 2.25, 0.0), 0.17, 0.15), sdCyl(p - vec3(0.0, 2.08, 0.0), 0.30, 0.02));   // şapka
    if (t < d) { d = t; mat = 3.0; }
    vec2 q = vec2(length(p.xz) - 0.29, p.y - 1.60);                                          // atkı
    t = min(length(q) - 0.075, sdCapsule(p, vec3(0.22, 1.58, -0.20), vec3(0.26, 1.18, -0.32), 0.06));
    if (t < d) { d = t; mat = 4.0; }
    t = min(sdCapsule(p, vec3(0.38, 1.32, 0.0), vec3(0.95, 1.68, -0.05), 0.025),
            sdCapsule(p, vec3(-0.38, 1.32, 0.0), vec3(-0.95, 1.62, -0.05), 0.025));          // dal kollar
    if (t < d) { d = t; mat = 5.0; }
    return d;
  }

  vec3 snowmanNormal(vec3 p) {
    const vec2 e = vec2(0.012, -0.012);
    float m;
    return normalize(e.xyy * mapSnowman(p + e.xyy, m) + e.yyx * mapSnowman(p + e.yyx, m) +
                     e.yxy * mapSnowman(p + e.yxy, m) + e.xxx * mapSnowman(p + e.xxx, m));
  }

  // ---- Ağaç duvarı (arka plandaki orman) ----------------------------------
  // Yola paralel, gürültüyle kabartılmış "yaprak duvarı": kamera hareket edince
  // paralaks gerçek olur ama maliyet düşüktür. Gökyüzünü kapatmasın diye alçak.
  bool treeLayer(vec3 ro, vec3 rd, float side, float x0, float seed, out float tHit, out vec3 col) {
    float tw = (side * x0 - ro.x) / rd.x;
    if (tw <= 0.0) return false;
    vec3 hp = ro + rd * tw;
    if (hp.y < 0.0) return false;

    float lod = exp(-tw / 55.0);
    float top = 5.0 + 3.2 * noise2(vec2(hp.z * 0.11 + seed, 3.1)) + 1.8 * noise2(vec2(hp.z * 0.5 + seed, 7.7));
    top *= 1.0 - 0.88 * smoothstep(12.0, 60.0, hp.z - ro.z);   // uzakta alçalır: ufuk açılır
    float ragged = (fbm(vec2(hp.z * 0.55 + seed, hp.y * 0.55), lod) - 0.5) * 4.5;
    if (hp.y > top + ragged) return false;

    float leaf = fbm(vec2(hp.z * 1.6 + seed, hp.y * 1.6), lod);
    float lit = side < 0.0 ? 1.35 : 0.45;                       // sol taraf daha çok ışık alır
    float canopy = smoothstep(0.6, 5.0, hp.y);
    float reach = 0.30 + 0.70 * smoothstep(8.0, 80.0, hp.z - ro.z);

    col = vec3(0.005, 0.010, 0.012)
        + vec3(0.022, 0.036, 0.034) * leaf * lod * (1.0 + 3.0 * u_day * (W_SPR + W_SUM))
        + gLeafTint * pow(leaf, 2.8) * lit * (0.25 + 0.75 * canopy) * reach * 2.1
          * (1.0 - 0.55 * W_WIN) * (0.7 + 0.7 * u_day)
        + vec3(0.30, 0.38, 0.58) * pow(leaf, 3.4) * canopy * u_cover * (0.35 + 0.65 * gLightStr) * 0.9;
    tHit = tw;
    return true;
  }

  // ---- Tek tek ağaçlar (mevsimden mevsime renk değiştirir) -----------------
  const float TREE_SPACING = 11.0;

  vec3 autumnColor(float h) {
    if (h < 0.30) return vec3(1.00, 0.42, 0.06);   // turuncu
    if (h < 0.55) return vec3(0.90, 0.17, 0.05);   // kırmızı
    if (h < 0.80) return vec3(1.00, 0.74, 0.14);   // sarı
    return vec3(0.72, 0.30, 0.05);                  // pas
  }

  // Ağacın o anki yaprak rengi: dört mevsimin ağırlıklı karışımı.
  vec3 treeBase(float h6, float leaf) {
    vec3 aut = autumnColor(h6);
    vec3 win = vec3(0.20, 0.12, 0.08);
    // İlkbahar: bazı ağaçlar çiçek açar (pembe), diğerleri taze yeşildir.
    vec3 spr = h6 < 0.52 ? mix(vec3(1.00, 0.60, 0.76), vec3(1.00, 0.88, 0.93), leaf)
                         : vec3(0.40, 0.80, 0.28);
    vec3 sum = vec3(0.10 + 0.10 * h6, 0.46 + 0.10 * leaf, 0.09);
    return aut * W_AUT + win * W_WIN + spr * W_SPR + sum * W_SUM;
  }

  // Yol boyunca tekrar eden hücrelerde elipsoid taçlı ağaçlar. Işın +z'ye ilerlediği
  // için hücreleri yakından uzağa tarayıp en yakın çarpmayı alıyoruz. Kışın yapraklar
  // dökülür (taç delik deşik olur), kalan kümeler karla kaplanır; ilkbaharda kar erir.
  bool autumnTrees(vec3 ro, vec3 rd, float side, out float tHit, out vec3 col) {
    float tA = (side * 6.0 - ro.x) / rd.x;
    if (tA <= 0.0) return false;
    int k0 = int(floor((ro.z + rd.z * tA) / TREE_SPACING)) - 1;
    float best = 1e9;
    vec3 bc = vec3(0.0);
    float shedThr = W_WIN * 0.56 + W_SPR * 0.16;              // yaprak seyrekliği
    float snowCap = smoothstep(0.25, 0.85, u_cover);

    for (int i = 0; i < 10; i++) {
      float k = float(k0 + i);
      vec2 sd = vec2(k, side);
      float h1 = hash21(sd + 0.13), h2 = hash21(sd + 7.7), h3 = hash21(sd + 19.1);
      float h4 = hash21(sd + 31.7), h5 = hash21(sd + 53.3), h6 = hash21(sd + 71.9);
      if (h1 < 0.15) continue;                                  // bazı hücreler boş kalır
      float zr = (k + 0.5) * TREE_SPACING - ro.z;
      if (zr > 75.0 || (zr > 16.0 && h1 < 0.58)) continue;      // orta/uzak mesafede seyrek

      vec3 ctr = vec3(side * (7.6 + 4.0 * h2), 0.0, (k + 0.15 + 0.7 * h3) * TREE_SPACING);
      float hc = 4.6 + 2.4 * h4;
      vec3 rr = vec3(2.1 + 1.2 * h5, 1.9 + 0.8 * h4, 2.1 + 1.2 * h5);

      // Taç: üç elipsoidin birleşimi -> düzensiz, doğal bir ağaç silüeti.
      for (int bi = 0; bi < 3; bi++) {
        float sgn = bi == 1 ? -1.0 : 1.0;
        vec3 off = bi == 0 ? vec3(0.0)
                 : vec3(sgn * (1.2 + 0.7 * h5), 0.35 * h4 - 0.25 + float(bi) * 0.25, (h3 - 0.5) * 2.6 * sgn);
        vec3 rb = rr * (bi == 0 ? 1.0 : 0.74);
        vec3 cc = vec3(ctr.x, hc, ctr.z) + off;

        vec3 pn = (ro - cc) / rb, dn = rd / rb;
        float qa = dot(dn, dn), qb = dot(pn, dn), qc = dot(pn, pn) - 1.0;
        float disc = qb * qb - qa * qc;
        if (disc > 0.0) {
          float t = (-qb - sqrt(disc)) / qa;
          if (t > 0.0 && t < best) {
            vec3 hp = ro + rd * t;
            vec3 n = normalize((hp - cc) / (rb * rb));
            float lod = exp(-t / 45.0);
            float leaf = fbm(vec2(atan(n.x, n.z) * 4.4 + k * 3.0 + float(bi) * 7.0, n.y * 5.2 + h6 * 9.0), lod);
            if (leaf < shedThr) continue;                       // yaprak yok: içinden bakılır

            float lit = clamp(dot(n, LIGHT) * 0.6 + 0.55, 0.0, 1.0);
            float rim = pow(1.0 - clamp(dot(n, -rd), 0.0, 1.0), 2.0);
            float under = 0.40 + 0.60 * smoothstep(-0.7, 0.2, n.y);
            float side_k = side < 0.0 ? 1.0 : 0.82;
            vec3 base = treeBase(h6, leaf);
            vec3 foliage = base * (0.45 + 0.55 * lit + 0.30 * u_day) * (0.45 + 1.5 * leaf * leaf)
                         * under * side_k * 0.82
                         + AMBER * rim * (0.25 + 0.75 * leaf) * 0.55;

            // Kar: yukarı bakan yüzeylerde birikir, ay/güneş ışığını yansıtır.
            float cap = snowCap * smoothstep(-0.15, 0.55, n.y + (leaf - 0.5) * 0.9);
            vec3 snowT = vec3(0.60, 0.70, 0.92) * (0.22 + 0.60 * gLightStr + 0.30 * lit);
            foliage = mix(foliage, snowT, cap);
            best = t;
            bc = foliage;
          }
        }
      }

      // Gövde (dikey silindir)
      vec2 o2 = ro.xz - ctr.xz, d2 = rd.xz;
      float ca = dot(d2, d2), cb = dot(o2, d2), cc2 = dot(o2, o2) - 0.075;
      float cd = cb * cb - ca * cc2;
      if (cd > 0.0 && ca > 1e-6) {
        float t = (-cb - sqrt(cd)) / ca;
        float y = ro.y + rd.y * t;
        if (t > 0.0 && t < best && y > 0.0 && y < hc - 0.6) {
          best = t;
          bc = vec3(0.030, 0.018, 0.010) + AMBER * 0.10 * clamp(y / 3.0, 0.0, 1.0)
             + vec3(0.30, 0.36, 0.52) * snowCap * 0.35 * smoothstep(0.5, 1.0, fract(y * 1.7 + h6));
        }
      }
    }
    tHit = best;
    col = bc;
    return best < 1e8;
  }

  // ---- Çit direkleri (yol kenarı, derinlik ipucu) -------------------------
  bool fencePost(vec3 ro, vec3 rd, float side, out float tHit, out vec3 col) {
    float tp = (side * 4.7 - ro.x) / rd.x;
    if (tp <= 0.0 || tp > 75.0) return false;
    vec3 hp = ro + rd * tp;
    if (hp.y < 0.0 || hp.y > 1.2) return false;
    float d = abs(fract(hp.z / 5.0 + 0.5) - 0.5) * 5.0;
    if (d > 0.07) return false;
    tHit = tp;
    col = vec3(0.030, 0.018, 0.010) * (1.0 + 2.0 * u_day) + AMBER * 0.45 * smoothstep(0.9, 1.2, hp.y)
        + vec3(0.62, 0.72, 0.92) * u_cover * smoothstep(1.02, 1.18, hp.y) * 0.8;
    return true;
  }

  // ---- Zemin: yol + banket (mevsimlik çimen, çiçek, yaprak, kar) -----------
  vec3 groundShade(vec3 hp, float t) {
    float ax  = abs(hp.x);
    float wxx = max(fwidth(hp.x), 1e-4);
    float wz  = max(fwidth(hp.z), 1e-4);

    float road = clamp((ROAD_W - ax) / wxx + 0.5, 0.0, 1.0);

    // Işık huzmesi: yolun ortasında, uzaklaştıkça genişler ve yoğunlaşır.
    float bw = 1.1 + 0.035 * t;
    float beam = exp(-(ax * ax) / (bw * bw));
    float streak = 0.55 + 0.45 * noise2(vec2(hp.x * 1.8, hp.z * 0.05));
    float lightK = beam * streak * (0.50 + 0.50 * smoothstep(0.0, 55.0, t)) * (0.45 + 0.55 * gLightStr);

    // Asfalt (gündüz gökyüzünden gri bir aydınlık alır)
    vec3 asphalt = (vec3(0.016, 0.022, 0.040) + vec3(0.085, 0.090, 0.105) * u_day)
                 * (0.75 + 0.5 * noise2(hp.xz * vec2(2.0, 0.5)));
    asphalt += AMBER * lightK * (0.95 - 0.45 * u_day);
    float glitter = pow(noise2(hp.xz * 38.0), 9.0);
    asphalt += AMBER * glitter * lightK * exp(-t / 14.0) * 2.4;

    // Banket: mevsime göre çimen rengi; sonbahar/kışta ışık parıltıları.
    float gn = noise2(hp.xz * 4.0) * 0.6 + noise2(hp.xz * 13.0) * 0.4;
    vec3 grassCol = W_AUT * vec3(0.008, 0.014, 0.011) + W_WIN * vec3(0.010, 0.014, 0.020)
                  + W_SPR * vec3(0.040, 0.115, 0.035) + W_SUM * vec3(0.050, 0.140, 0.030);
    vec3 verge = grassCol * (0.45 + 0.55 * gLightStr + 0.9 * u_day) * (0.6 + 0.8 * gn)
               + AMBER * pow(gn, 3.0) * 0.22 * exp(-t / 45.0) * (0.35 + 0.65 * smoothstep(0.0, 60.0, t)) * (W_AUT + W_WIN)
               + vec3(0.05, 0.05, 0.06) * (1.0 - smoothstep(ROAD_W, ROAD_W + 1.1, ax)) * 0.5 * gn;

    vec3 col = mix(verge, asphalt, road);

    // Yola ve banketlere dökülmüş sonbahar yaprakları (kar gelince örtülür).
    float lf = pow(noise2(hp.xz * 6.5 + 3.0), 9.0);
    float lh = hash21(floor(hp.xz * 6.5));
    vec3 leafCol = mix(vec3(0.95, 0.30, 0.05), vec3(1.0, 0.72, 0.12), lh);
    float edgeK = smoothstep(1.6, 3.4, ax) * (1.0 - smoothstep(ROAD_W + 3.0, ROAD_W + 4.5, ax));
    float leafAmt = W_AUT * (0.45 + 0.55 * (1.0 - u_cover));
    col += leafCol * lf * (0.20 + 0.80 * edgeK) * 1.1 * exp(-t / 30.0) * leafAmt;

    // İlkbahar ve yaz çiçekleri: banketlerde beyaz/sarı/pembe benekler.
    float fw = pow(noise2(hp.xz * 8.0 + 17.0), 11.0);
    float fh = hash21(floor(hp.xz * 8.0));
    vec3 fcol = fh < 0.34 ? vec3(1.0, 0.95, 0.85) : (fh < 0.67 ? vec3(1.0, 0.84, 0.20) : vec3(0.95, 0.45, 0.75));
    col += fcol * fw * (W_SPR + 0.7 * W_SUM) * (0.30 + 0.70 * gLightStr) * exp(-t / 28.0) * 1.7
         * (1.0 - 0.9 * road) * (1.0 - u_cover);

    // Kar örtüsü: önce banketlerde ve yamalı başlar, sonra yola yayılır; ilkbaharda erir.
    float blotch = noise2(hp.xz * 0.35) * 0.5 + noise2(hp.xz * 1.9) * 0.5;
    float covVerge = smoothstep(0.0, 0.25, u_cover * 1.45 - blotch * 0.9);
    float covRoad  = smoothstep(0.0, 0.25, u_cover * 1.30 - blotch * 0.9 - 0.30);
    float cov = mix(covVerge, covRoad, road);
    vec3 snowCol = mix(vec3(0.52, 0.60, 0.78), vec3(1.0, 0.78, 0.62), 1.0 - u_night)
                 * (0.11 + 0.25 * gLightStr)
                 + AMBER * lightK * (0.30 + 0.30 * road)
                 + vec3(0.8, 0.9, 1.0) * pow(noise2(hp.xz * 46.0 + floor(u_time * 3.0) * 0.7), 14.0) * 1.5
                   * exp(-t / 22.0) * (0.3 + 0.7 * u_night);
    col = mix(col, snowCol, cov);

    // Kenar çizgileri (beyaz) ve orta kesik çizgi; karla örtülür.
    float line = clamp((0.08 - abs(ax - 3.38)) / wxx + 0.5, 0.0, 1.0) * min(1.0, 0.16 / wxx);
    col = mix(col, vec3(0.62, 0.64, 0.70) * (0.30 + 1.1 * lightK + 0.3 * smoothstep(0.0, 60.0, t) + 0.7 * u_day),
              line * 0.85 * (1.0 - cov));

    float d = fract(hp.z / 6.0) * 6.0;
    float dashZ = clamp((3.0 - d) / wz + 0.5, 0.0, 1.0) * clamp(d / wz + 0.5, 0.0, 1.0);
    dashZ = mix(dashZ, 0.5, smoothstep(1.0, 4.0, wz));
    float dashX = clamp((0.07 - ax) / wxx + 0.5, 0.0, 1.0) * min(1.0, 0.14 / wxx);
    col = mix(col, AMBER * (0.35 + 0.9 * lightK), dashX * dashZ * 0.7 * (1.0 - cov));

    // Figürün gölgesi
    if (u_runnerAlpha > 0.001) {
      float sh = figureShadow(vec3(hp.x, 0.0, hp.z));
      col *= mix(1.0 - 0.9 * u_runnerAlpha, 1.0, sh);
    }
    return col;
  }

  // ---- Ana ----------------------------------------------------------------
  void main() {
    vec2 c = gl_FragCoord.xy;
    float sa = u_grid.x / u_grid.y * u_cellAspect;
    vec2 p = (c + 0.5) / u_grid * 2.0 - 1.0;
    p.x *= sa;

    vec3 ro = u_cam;
    vec3 rd = normalize(vec3(p.x, p.y - VP_Y, F));

    // Güneş/ay konumu ve ışık yönü: gündüz güneş, gece ay.
    gSun  = vec2(A_SUN,  ridgeH(A_SUN)  + u_sunRel);
    gMoon = vec2(A_MOON, ridgeH(A_MOON) + u_moonRel);
    float nk = smoothstep(0.30, 0.70, u_night);
    gLightA   = mix(gSun.x, gMoon.x, nk);
    gLightStr = mix(mix(0.25 + 0.75 * u_twilight, 0.65, nk), 1.0, u_day);
    gLight    = normalize(vec3(gLightA, max(mix(gSun.y, gMoon.y, nk), 0.16), 1.0));
    // Duvar yapraklarının parıltı tonu: sonbaharda sıcak, kışın soğuk, ilkbahar/yazda yeşil.
    gLeafTint = W_AUT * AMBER + W_WIN * vec3(0.30, 0.38, 0.58)
              + W_SPR * vec3(0.50, 0.85, 0.40) + W_SUM * vec3(0.28, 0.72, 0.24);

    vec3 fogCol = hazeColor(rd);

    // Türev (fwidth) kullanan zemin hesabı dallanmanın dışında yapılır.
    bool below = rd.y < -0.0006;
    float tG = below ? -ro.y / rd.y : 1e9;
    float tSafe = min(tG, 1e5);
    vec3 ground = groundShade(ro + rd * tSafe, tSafe);

    // Ağaç duvarları: her yanda iki katman (derinlik için), en yakın olan kazanır.
    float tT = 1e9;
    vec3 cT = vec3(0.0);
    if (abs(rd.x) > 1e-4) {
      float side = rd.x < 0.0 ? -1.0 : 1.0;
      float th; vec3 tc;
      if (treeLayer(ro, rd, side, 9.5, 0.0, th, tc)) { tT = th; cT = tc; }
      else if (treeLayer(ro, rd, side, 15.0, 5.0, th, tc)) { tT = th; cT = tc * 0.8; }
    }

    if (abs(rd.x) > 1e-4) {
      float side2 = rd.x < 0.0 ? -1.0 : 1.0;
      float tq; vec3 cq;
      if (autumnTrees(ro, rd, side2, tq, cq) && tq < tT) { tT = tq; cT = cq; }
      if (fencePost(ro, rd, side2, tq, cq) && tq < tT) { tT = tq; cT = cq; }
    }

    vec3 col;
    float tScene;
    if (tT < tG) {
      col = cT; tScene = tT;
    } else if (below) {
      col = ground; tScene = tG;
    } else {
      col = mountains(rd, skyColor(rd)); tScene = 1e5;
    }

    // Uzaklık sisi: yolun ucundaki ışığa karışır.
    float fog = tScene > 9e4 ? 0.0 : 0.85 * (1.0 - exp(-tScene * 0.0105));
    col = mix(col, fogCol, fog);

    // Ufukta uzak kasabanın sıcak ışıkları (gece belirir).
    if (below && tG > 90.0) {
      float v = step(0.9935, hash21(floor(c * vec2(0.5, 1.0)) + 7.0));
      col += vec3(1.0, 0.72, 0.35) * v * 0.75 * (0.25 + 0.75 * u_night);
    }

    // ---- Kardan adam: kar biriktikçe belirir, erirken küçülür -------------
    if (u_snowman.y > 0.03) {
      float sc = u_snowman.y * 1.25;
      vec3 sPos = vec3(SNOWMAN_X, 0.0, u_snowman.x);
      vec3 sCtr = sPos + vec3(0.0, 1.1 * sc, 0.0);
      vec3 soc = ro - sCtr;
      float sb = dot(soc, rd);
      float sdisc = sb * sb - (dot(soc, soc) - sq(1.6 * sc));
      if (sdisc > 0.0) {
        float ssq = sqrt(sdisc);
        float st0 = max(-sb - ssq, 0.0);
        float st1 = -sb + ssq;
        float spix = 1.0 / u_grid.y / F;
        float stt = st0, sMinR = 1e9, sMin = st0;
        float smat;
        for (int i = 0; i < 48; i++) {
          float d = mapSnowman((ro + rd * stt - sPos) / sc, smat) * sc;
          float r = d / (stt * spix);
          if (r < sMinR) { sMinR = r; sMin = stt; }
          if (d < 0.0012 * stt) break;
          stt += max(d * 0.9, 0.004);
          if (stt > st1) break;
        }
        float scov = 1.0 - smoothstep(0.35, 1.15, sMinR);
        if (scov > 0.0 && sMin < tScene) {
          vec3 sq3 = (ro + rd * sMin - sPos) / sc;
          float mt;
          mapSnowman(sq3, mt);
          vec3 n = snowmanNormal(sq3);
          float diff = clamp(dot(n, LIGHT) * 0.5 + 0.5, 0.0, 1.0);
          float rim = pow(1.0 - clamp(dot(n, -rd), 0.0, 1.0), 2.2);
          float lightLvl = 0.20 + 0.60 * gLightStr;
          vec3 sc3;
          if (mt < 0.5) {
            sc3 = vec3(0.80, 0.86, 1.00) * lightLvl * (0.60 + 1.00 * diff) * 1.35;
            sc3 += vec3(0.8, 0.9, 1.0) * pow(noise2(sq3.xy * 30.0 + sq3.z * 17.0 + floor(u_time * 3.0)), 14.0) * 0.8;
          } else if (mt < 1.5) {
            sc3 = vec3(1.0, 0.42, 0.05) * (0.30 + 0.55 * gLightStr);
          } else if (mt < 2.5) {
            sc3 = vec3(0.02, 0.02, 0.025);
          } else if (mt < 3.5) {
            sc3 = vec3(0.03, 0.03, 0.05);
          } else if (mt < 4.5) {
            sc3 = vec3(0.80, 0.08, 0.10) * (0.30 + 0.55 * gLightStr);
          } else {
            sc3 = vec3(0.10, 0.06, 0.03);
          }
          sc3 += AMBER * rim * 0.40;
          float sfg = 0.85 * (1.0 - exp(-sMin * 0.0105));
          sc3 = mix(sc3, fogCol, sfg);
          col = mix(col, sc3, scov);
        }
      }
    }

    // ---- Figür: sınır küresi içindeki ışınları SDF ile izle ---------------
    if (u_runnerAlpha > 0.001) {
      vec3 ctr = vec3(0.0, 0.95, u_runnerZ);
      vec3 oc = ro - ctr;
      float b = dot(oc, rd);
      float cc = dot(oc, oc) - 1.35 * 1.35;
      float disc = b * b - cc;
      if (disc > 0.0) {
        float sqd = sqrt(disc);
        float t0 = max(-b - sqd, 0.0);
        float t1 = -b + sqd;
        float pixR = 1.0 / u_grid.y / F;           // 1 hücrenin yarı açısı (yaklaşık)

        float tt = t0, minR = 1e9, tMin = t0;
        for (int i = 0; i < 56; i++) {
          float d = mapRunner(ro + rd * tt);
          float r = d / (tt * pixR);
          if (r < minR) { minR = r; tMin = tt; }
          if (d < 0.0012 * tt) break;
          tt += max(d * 0.9, 0.004);
          if (tt > t1) break;
        }

        float cov = 1.0 - smoothstep(0.35, 1.15, minR);
        // ASCII'ye yakışan "dijital çözülme": hücreler rastgele sönerek kaybolur.
        float keep = step(hash21(c + floor(u_time * 7.0)), u_runnerAlpha);
        cov *= keep;

        if (cov > 0.0 && tMin < tScene) {
          vec3 q = ro + rd * tMin;
          vec3 n = runnerNormal(q);
          float rim = pow(1.0 - clamp(dot(n, -rd), 0.0, 1.0), 2.2);
          // Arkadan aydınlanma: kenarlar ışık renginde, üst yüzeyler gökyüzünden hafif mavi.
          vec3 rc = vec3(0.010, 0.012, 0.022)
                  + vec3(0.06, 0.09, 0.17) * (max(n.y, 0.0) + 0.3 * abs(n.x))
                  + AMBER * (0.85 * rim + 0.30 * max(n.z, 0.0));
          float fg = 0.85 * (1.0 - exp(-tMin * 0.0105));
          rc = mix(rc, fogCol, fg);
          col = mix(col, rc, cov);
        }
      }
    }

    // Havada süzülen küçük parçalar: sonbaharda yapraklar, ilkbaharda çiçek yaprakları,
    // yazın polen. Kışın yerini kar taneleri alır.
    float sway = c.x + floor(sin(u_time * 0.7 + c.y * 0.11) * 1.6);
    float fy = floor(c.y + u_time * 5.0);
    float fallK = W_AUT + 0.8 * W_SPR + 0.30 * W_SUM;
    float fl = step(0.9991, hash21(vec2(sway, fy))) * step(hash21(vec2(sway * 0.7, fy + 5.0)), fallK);
    float fv = hash21(vec2(sway * 1.3, fy));
    vec3 leafP  = mix(vec3(1.0, 0.32, 0.05), vec3(1.0, 0.78, 0.16), fv);
    vec3 petalP = mix(vec3(1.0, 0.62, 0.78), vec3(1.0, 0.92, 0.95), fv);
    vec3 pollenP = vec3(1.0, 0.96, 0.70);
    vec3 flc = (leafP * W_AUT + petalP * W_SPR + pollenP * W_SUM) / max(W_AUT + W_SPR + W_SUM, 1e-3);
    col = mix(col, flc * 0.95, fl);

    // Kar taneleri: üç derinlik katmanı (yakın olan hızlı ve iri), rüzgârla savrulur.
    float flake = 0.0;
    for (int L = 0; L < 3; L++) {
      float fL = float(L);
      float speed = 5.0 + fL * 4.5;
      float sx = c.x + floor(sin(u_time * (0.5 + fL * 0.2) + c.y * (0.06 + fL * 0.02) + fL * 2.0) * (1.5 + fL)
                             + u_time * (1.0 + fL * 0.5));
      float sy = floor(c.y + u_time * speed);
      float h = hash21(vec2(sx + fL * 91.0, sy + fL * 37.0));
      float thr = 1.0 - (0.0028 + 0.0036 * fL) * u_snowFall;
      flake = max(flake, step(thr, h) * (0.65 + 0.12 * fL));
    }
    col = max(col, vec3(0.86, 0.93, 1.0) * flake);

    // Işıkta uçuşan toz zerreleri: sıcak mevsimlerde parlak alanlarda yanıp söner.
    float mote = step(0.9972, hash21(c * 1.7 + floor(u_time * 3.0)));
    col += HAZE * 0.8 * mote * smoothstep(0.12, 0.45, luma(col)) * (1.0 - W_WIN);

    // Hafif vinyet + açılış
    vec2 q2 = vec2(p.x / sa, p.y);
    col *= 1.0 - 0.22 * pow(length(q2 * vec2(0.8, 0.7)), 2.2);
    col *= u_fade;
    outColor = vec4(col, 1.0);
  }
  `;

  const ASCII_FS = `#version 300 es
  precision highp float;

  uniform sampler2D u_scene;     // cols x rows (LINEAR filtreli)
  uniform sampler2D u_atlas;     // LEVELS x VARIANTS karakter dokusu
  uniform vec2  u_grid;
  uniform vec2  u_cellPx;        // hücre boyutu (cihaz pikseli, tam sayı)
  uniform vec2  u_atlasGrid;     // LEVELS, VARIANTS
  uniform float u_time;

  out vec4 outColor;

  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  void main() {
    vec2 fc = gl_FragCoord.xy;
    vec2 cell = min(floor(fc / u_cellPx), u_grid - 1.0);
    vec2 local = fc - cell * u_cellPx;                // 0..cellPx

    vec3 c = texelFetch(u_scene, ivec2(cell), 0).rgb;
    float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));

    // Parlaklık -> karakter yoğunluk seviyesi (karanlık alanlar seyrek kalır).
    float l = clamp(pow(lum, 0.85) * 1.30, 0.0, 0.9999);
    float level = floor(l * u_atlasGrid.x);

    // Aynı yoğunluktaki karakterlerden hücreye özgü birini seç (matris dokusu).
    float h = hash21(cell);
    float flick = step(0.985, hash21(cell + 17.0)) * floor(u_time * 3.0);
    float variant = floor(fract(h + flick * 0.37) * u_atlasGrid.y);

    vec2 auv = vec2(level * u_cellPx.x + local.x,
                    (variant + 1.0) * u_cellPx.y - local.y) / (u_atlasGrid * u_cellPx);
    float mask = texture(u_atlas, auv).r;

    // Renk: hücrenin gerçek rengi; glifler alanın yalnızca bir kısmını kapladığı
    // için kazanç uygulayıp parlaklığı geri kazanıyoruz (ama karartıyı şişirmiyoruz).
    vec3 ink = min(pow(c, vec3(0.92)) * 2.1, vec3(1.5));
    vec3 col = ink * mask;

    // Yumuşak parıltı: küçük dokudan bulanık örnekleme (ASCII'nin arkasında ışık).
    vec2 uv = fc / (u_cellPx * u_grid);
    vec2 px = 1.0 / u_grid;
    vec3 bloom = vec3(0.0);
    for (int i = 0; i < 8; i++) {
      float a = float(i) * 0.7853982;
      bloom += texture(u_scene, uv + vec2(cos(a), sin(a)) * px * 2.6).rgb;
      bloom += texture(u_scene, uv + vec2(cos(a), sin(a)) * px * 6.0).rgb * 0.6;
    }
    bloom *= 1.0 / 12.8;
    col += bloom * 0.22;

    outColor = vec4(col, 1.0);
  }`;

  global.SHADERS = { VERTEX, SCENE_FS, ASCII_FS };
})(window);
