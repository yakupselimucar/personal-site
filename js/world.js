/**
 * Dünyanın zaman içindeki hali: dört mevsim ve günün saatleri, bir döngü olarak.
 *
 * Fikir: her mevsim kendi ışığıyla gelir, böylece döngü hem mevsimi hem günü anlatır.
 *   sonbahar  -> gün batımı (altın ışık, turuncu yapraklar)
 *   kış       -> gece (ay ışığı, kar yağışı, kardan adam)
 *   ilkbahar  -> şafak (pembe-altın gökyüzü, çiçekler, kar erir)
 *   yaz       -> öğle (mavi gökyüzü, yemyeşil ağaçlar)
 * ve sonra tekrar sonbahar gün batımına dönülür.
 *
 * Neden ayrı bir dosya? Sahnenin "hikâyesi" sanat yönetimiyle ilgili; shader'dan
 * bağımsız, düz sayılarla ayarlanabilmeli. Çıktıların her biri bir shader
 * `uniform`'una karşılık gelir (js/main.js'te bağlanıyor).
 *
 * `tau` döngü içindeki konumdur (0..1). Tüm eğriler anahtar karelerle tanımlı;
 * ilk ve son anahtar aynı değere sahip olmalı ki döngü dikişsiz kapansın.
 */
(function (global) {
  'use strict';

  /** Bir tam döngünün süresi (saniye): 4 mevsim ≈ 150 sn. */
  const PERIOD = 150;

  const clamp01 = (x) => Math.min(1, Math.max(0, x));
  const smoothstep = (a, b, x) => {
    const t = clamp01((x - a) / (b - a));
    return t * t * (3 - 2 * t);
  };
  const lerp = (a, b, t) => a + (b - a) * t;
  const mix3 = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
  const scale3 = (a, k) => [a[0] * k, a[1] * k, a[2] * k];

  /** Anahtar kareler arasında yumuşak (smoothstep) geçişli eğri. */
  function curve(keys, tau) {
    for (let i = 0; i < keys.length - 1; i++) {
      const [t0, v0] = keys[i];
      const [t1, v1] = keys[i + 1];
      if (tau >= t0 && tau <= t1) {
        return lerp(v0, v1, smoothstep(t0, t1, tau));
      }
    }
    return keys[keys.length - 1][1];
  }

  // --- Anahtar kareler: [tau, değer] ---------------------------------------
  /** Güneşin dağ sırtına göre yüksekliği (negatif = sırtın arkasında). */
  const SUN = [[0, 0.09], [0.16, -0.10], [0.52, -0.10], [0.70, 0.12], [0.86, 0.30], [1, 0.09]];
  /** Ayın dağ sırtına göre yüksekliği. */
  const MOON = [[0, -0.12], [0.12, -0.10], [0.30, 0.10], [0.50, 0.15], [0.62, -0.05], [0.68, -0.12], [1, -0.12]];
  /** Gece derinliği. */
  const NIGHT = [[0, 0], [0.10, 0], [0.30, 1], [0.50, 1], [0.60, 0.30], [0.68, 0], [1, 0]];
  /** Gün batımı/şafak kızıllığı. */
  const TWILIGHT = [[0, 1], [0.107, 1], [0.293, 0], [0.50, 0], [0.60, 0.85], [0.68, 0.55], [0.78, 0.12], [0.90, 0.25], [1, 1]];
  /** Zemindeki kar örtüsü: kışın birikir, ilkbaharda erir. */
  const COVER = [[0, 0], [0.20, 0], [0.50, 1], [0.56, 1], [0.64, 0.30], [0.70, 0], [1, 0]];

  /** Mevsimlerin "tam hâlinde" olduğu anlar: sonbahar, kış, ilkbahar, yaz. */
  const SEASON_PEAKS = [0.04, 0.34, 0.60, 0.82];

  // --- Renkler ---------------------------------------------------------------
  const WARM_AMBER = [1.0, 0.56, 0.18];   // gün batımı ışığı
  const DAY_LIGHT = [1.0, 0.92, 0.78];    // öğle güneşi
  const MOON_BLUE = [0.46, 0.62, 1.0];    // ay ışığı
  const WARM_HAZE = [1.0, 0.64, 0.32];    // ufuktaki gün batımı parıltısı
  const DAY_HAZE = [0.46, 0.60, 0.78];    // gündüz ufuk sisi (soluk mavi)
  const COOL_HAZE = [0.14, 0.22, 0.42];   // gece sisi
  const VILLAGE = [0.07, 0.045, 0.03];    // uzaktaki kasabanın sıcak ışığı

  /**
   * Dört mevsimin ağırlıkları (toplamı 1). Her mevsim zirvesinde bir süre "tam"
   * kalır (plato), sonra bir sonrakine yumuşakça geçer.
   * @returns {number[]} [sonbahar, kış, ilkbahar, yaz]
   */
  function seasonWeights(tau) {
    const peaks = SEASON_PEAKS;
    const w = [0, 0, 0, 0];
    let x = tau;
    if (x < peaks[0]) x += 1;                       // yaz -> sonbahar sarmalı
    for (let i = 0; i < 4; i++) {
      const a = peaks[i];
      const b = i === 3 ? peaks[0] + 1 : peaks[i + 1];
      if (x >= a && x < b) {
        const u = smoothstep(0.2, 0.8, (x - a) / (b - a));
        w[i] = 1 - u;
        w[(i + 1) % 4] = u;
        break;
      }
    }
    return w;
  }

  /**
   * @param {number} t Saniye (yürüyüşle aynı saat)
   * @param {(t:number)=>number} cameraZ Kameranın o andaki z konumu (kardan adamı
   *        kameranın biraz ilerisine yerleştirmek için)
   */
  function at(t, cameraZ) {
    const cycle = Math.floor(t / PERIOD);
    const cycleT = t - cycle * PERIOD;
    const tau = cycleT / PERIOD;

    const sunRel = curve(SUN, tau);
    const moonRel = curve(MOON, tau);
    const night = curve(NIGHT, tau);
    const twilight = curve(TWILIGHT, tau);
    const cover = curve(COVER, tau);
    const season = seasonWeights(tau);

    // Güneş yeterince yükselince gündüz mavisi başlar.
    const day = smoothstep(0.12, 0.30, sunRel) * (1 - night);
    const nk = smoothstep(0.25, 0.85, night);

    const winter = season[1];
    // Kar yağışı kışa girerken başlar, kış sonunda diner; hafifçe dalgalanır.
    const snowFall = smoothstep(0.12, 0.6, winter) * (0.88 + 0.12 * Math.sin(t * 0.21));

    const lightWarm = mix3(WARM_AMBER, DAY_LIGHT, day);
    const amber = mix3(lightWarm, scale3(MOON_BLUE, 0.9), nk);
    const hazeWarm = mix3(scale3(WARM_HAZE, 0.30 + 0.70 * twilight), scale3(DAY_HAZE, 0.9), day);
    const hazeCool = [
      COOL_HAZE[0] + VILLAGE[0],
      COOL_HAZE[1] + VILLAGE[1],
      COOL_HAZE[2] + VILLAGE[2],
    ];
    const haze = mix3(hazeWarm, hazeCool, nk);

    // Kardan adam her döngüde kışın ortasındaki kamera konumunun biraz ilerisinde durur.
    // Kar biriktikçe büyür, ilkbaharda erirken küçülür.
    const snowmanScale = smoothstep(0.35, 0.85, cover);
    const snowmanZ = cameraZ(cycle * PERIOD + 0.40 * PERIOD) + 13;

    return {
      night, day, twilight, cover, snowFall, sunRel, moonRel, season, cycleT,
      snowmanZ, snowmanScale, amber, haze,
    };
  }

  /** Test/kolaylık: hangi mevsimin baskın olduğu (0..3). */
  function dominantSeason(t) {
    const w = at(t, () => 0).season;
    return w.indexOf(Math.max(...w));
  }

  global.World = { at, dominantSeason, PERIOD, SEASON_PEAKS, STORY_FRAME: 0.34 * PERIOD };
})(window);
