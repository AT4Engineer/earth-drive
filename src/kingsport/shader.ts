/**
 * One Fabric material for the whole Kingsport detail layer (roads, paint,
 * sidewalks, curbs, building walls and roofs). st.x = code * 100 + u (m, < 100),
 * st.y = v (m). Textures are CC0 (ambientCG), sampled with world-space UVs.
 */
export const DETAIL_SHADER = `
float kHash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float kNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 w = f * f * (3.0 - 2.0 * f);
  return mix(mix(kHash(i), kHash(i + vec2(1.0, 0.0)), w.x), mix(kHash(i + vec2(0.0, 1.0)), kHash(i + vec2(1.0, 1.0)), w.x), w.y);
}
float kLine(float u, float c, float hw, float aa) {
  return 1.0 - smoothstep(hw - aa, hw + aa, abs(u - c));
}
czm_material czm_getMaterial(czm_materialInput materialInput) {
  czm_material m = czm_getDefaultMaterial(materialInput);
  vec2 st = materialInput.st;
  float code = floor(st.x / 100.0 + 0.00001);
  float u = st.x - code * 100.0;
  float v = st.y;
  float macro = kNoise(vec2(u, v) * 0.045) * 0.5 + kNoise(vec2(u, v) * 0.21) * 0.5;
  m.specular = 0.03;
  m.shininess = 8.0;
  if (code < 700.0) {
    // ---- Asphalt (texture + macro variation + wear) with lane paint.
    vec3 tex = texture(asphaltTex, vec2(u, v) / 3.2).rgb;
    // Darker, higher-contrast aggregate; fake relief from the texture's
    // screen-space gradient so the surface reads as rough, not flat gray.
    float lum = dot(tex, vec3(0.333));
    float relief = clamp(0.5 + 6.0 * (dFdx(lum) - dFdy(lum)), 0.0, 1.0);
    vec3 col = pow(tex, vec3(1.35)) * vec3(0.34, 0.345, 0.36) * (0.80 + 0.32 * macro);
    col *= 0.88 + 0.24 * relief;
    col += vec3(0.05) * step(0.985, kHash(floor(vec2(u, v) * 40.0)));
    float rest = code - 100.0;
    float W = floor(rest / 8.0) * 0.5;
    float lanes = max(1.0, floor((W - 0.4) / 3.4));
    float oneway = mod(floor(rest / 4.0), 2.0);
    float style = mod(rest, 4.0);
    float aa = max(fwidth(u) * 1.2, 0.015);
    float white = 0.0;
    float yellow = 0.0;
    float dash = step(fract(v / 12.0), 0.25);
    // u runs 0..W across the road.
    if (style >= 2.0) {
      white = max(kLine(u, 0.3, 0.07, aa), kLine(u, W - 0.3, 0.07, aa));
      if (oneway > 0.5) {
        for (int k = 1; k < 8; k++) {
          if (float(k) >= lanes) break;
          white = max(white, kLine(u, 0.35 + float(k) * 3.5, 0.06, aa) * dash);
        }
      } else {
        float c = W * 0.5;
        yellow = max(kLine(u, c - 0.15, 0.055, aa), kLine(u, c + 0.15, 0.055, aa));
        float per = floor(lanes / 2.0);
        for (int k = 1; k < 4; k++) {
          if (float(k) >= per) break;
          white = max(white, kLine(u, c - float(k) * 3.5, 0.06, aa) * dash);
          white = max(white, kLine(u, c + float(k) * 3.5, 0.06, aa) * dash);
        }
      }
    } else if (style >= 1.0 && oneway < 0.5) {
      float c = W * 0.5;
      yellow = max(kLine(u, c - 0.15, 0.055, aa), kLine(u, c + 0.15, 0.055, aa));
    } else if (style >= 1.0) {
      // One-way carriageway (e.g. a divided boulevard): yellow left edge,
      // white right edge, dashed lane lines.
      yellow = kLine(u, 0.3, 0.06, aa);
      white = kLine(u, W - 0.3, 0.07, aa);
      for (int k = 1; k < 4; k++) {
        if (float(k) >= lanes) break;
        white = max(white, kLine(u, 0.35 + float(k) * 3.5, 0.06, aa) * dash);
      }
    }
    if (style >= 2.0 && oneway > 0.5) {
      yellow = kLine(u, 0.3, 0.07, aa);
      white = max(white * (1.0 - yellow), 0.0);
    }
    float wear = 0.7 + 0.3 * kNoise(vec2(u * 3.0, v * 0.7));
    col = mix(col, vec3(0.82, 0.82, 0.80) * wear, white);
    col = mix(col, vec3(0.86, 0.64, 0.10) * wear, yellow);
    // Tire-polished wheel paths slightly darker.
    float lu = mod(u - 0.35, 3.5);
    float track = (1.0 - smoothstep(0.2, 0.5, abs(lu - 0.95))) + (1.0 - smoothstep(0.2, 0.5, abs(lu - 2.55)));
    col *= 1.0 - 0.07 * track * step(2.0, W * 0.25);
    m.diffuse = col;
    m.specular = 0.05 + 0.1 * max(white, yellow);
    m.shininess = 14.0;
    return m;
  }
  if (code < 710.0) {
    // ---- Road paint (crosswalk bars, stop bars).
    float wear = 0.72 + 0.28 * kNoise(vec2(u * 2.0, v * 2.0));
    m.diffuse = vec3(0.84, 0.84, 0.82) * wear;
    m.specular = 0.1;
    return m;
  }
  if (code >= 720.0 && code < 730.0) {
    // ---- Lawn / ground (late-November Tennessee: tired green, leaf litter).
    vec3 g = texture(grassTex, vec2(u, v) / 2.5).rgb;
    float patchN = kNoise(vec2(v * 0.07, u * 0.07 + v * 0.013));
    vec3 tint = mix(vec3(0.62, 0.72, 0.42), vec3(0.78, 0.62, 0.38), smoothstep(0.45, 0.8, patchN));
    m.diffuse = g * tint * (0.78 + 0.3 * kNoise(vec2(u, v) * 0.3));
    m.specular = 0.01;
    return m;
  }
  if (code < 800.0) {
    // ---- Concrete: sidewalk (joints), curb, skirt.
    vec3 c = texture(concreteTex, vec2(u, v) / 2.0).rgb * vec3(0.95, 0.94, 0.92);
    c *= 0.85 + 0.25 * macro;
    if (code == 710.0) {
      float aa = max(fwidth(v) * 1.5, 0.01);
      float joint = 1.0 - smoothstep(0.0, 0.025 + aa, min(fract(v / 1.5), 1.0 - fract(v / 1.5)) * 1.5);
      c *= 1.0 - 0.35 * joint;
    } else if (code == 712.0) {
      c *= 0.45;
    }
    m.diffuse = c;
    return m;
  }
  if (code >= 890.0) {
    // ---- Roofs: 890 flat (gravel/membrane), 891 asphalt shingles.
    float n = kNoise(vec2(u, v) * 3.0);
    vec3 c = code > 890.5 ? vec3(0.20, 0.19, 0.19) * (0.8 + 0.3 * n) : vec3(0.42, 0.41, 0.40) * (0.8 + 0.25 * n);
    if (code > 890.5) c *= 0.9 + 0.1 * step(0.5, fract(v / 0.2));
    m.diffuse = c;
    m.specular = 0.02;
    return m;
  }
  // ---- Building walls: code = 800 + kind * 10 + variant; u = along wall, v = height.
  float kv = code - 800.0;
  float kind = floor(kv / 10.0);
  float variant = kv - kind * 10.0;
  float hv = kHash(vec2(variant, kind));
  vec3 wall;
  float floorH = 3.3;
  float winW = 1.3;
  float winSpace = 3.2;
  float winBottom = 0.95;
  float winTop = 2.35;
  if (kind == 1.0 || kind == 6.0) {
    // Lap siding in muted residential colors.
    vec3 sid = mix(vec3(0.80, 0.78, 0.72), vec3(0.62, 0.66, 0.68), hv);
    sid = mix(sid, vec3(0.70, 0.62, 0.50), step(0.75, kHash(vec2(variant * 3.1, 7.0))));
    float lap = smoothstep(0.0, 0.03, fract(v / 0.2)) * 0.12;
    wall = sid * (0.92 + lap) * (0.92 + 0.12 * macro);
    winSpace = 3.8;
    floorH = 2.9;
    winBottom = 0.9;
    winTop = 2.2;
  } else if (kind == 2.0 || kind == 5.0 || kind == 7.0) {
    // Procedural running-bond red brick (rows 7.6 cm, bricks 20 cm), with
    // the CC0 brick photo as surface detail; fades to the average far away.
    float row = floor(v / 0.076);
    float bu = u / 0.205 + 0.5 * mod(row, 2.0);
    float bid = kHash(vec2(floor(bu), row));
    vec3 red = mix(vec3(0.46, 0.17, 0.11), vec3(0.62, 0.27, 0.16), bid);
    red = mix(red, vec3(0.36, 0.16, 0.12), step(0.88, bid));
    float fw = max(fwidth(v) / 0.076, fwidth(u) / 0.205);
    float mortar = max(1.0 - smoothstep(0.0, 0.12, min(fract(v / 0.076), 1.0 - fract(v / 0.076))),
                       1.0 - smoothstep(0.0, 0.05, min(fract(bu), 1.0 - fract(bu))));
    mortar = mix(mortar, 0.22, clamp(fw * 1.5, 0.0, 1.0));
    vec3 tint = mix(vec3(1.0), vec3(0.82, 0.86, 0.9), hv * 0.6);
    vec3 bc = mix(red, vec3(0.62, 0.58, 0.52), mortar) * tint;
    float detail = dot(texture(brickTex, vec2(u, v) / 1.15).rgb, vec3(0.333));
    wall = bc * (0.75 + 0.5 * detail) * (0.9 + 0.15 * macro);
  } else if (kind == 4.0) {
    // Metal panel industrial.
    vec3 p = mix(vec3(0.66, 0.67, 0.68), vec3(0.56, 0.58, 0.55), hv);
    wall = p * (0.85 + 0.15 * smoothstep(0.0, 0.05, abs(fract(u / 0.9) - 0.5)));
    winSpace = 12.0;
  } else {
    // Commercial: stucco / concrete block.
    vec3 blk = texture(blockTex, vec2(u, v) / 2.4).rgb;
    vec3 c = mix(vec3(1.05, 1.0, 0.9), vec3(0.95, 0.97, 1.0), hv);
    wall = blk * c * (0.9 + 0.12 * macro);
  }
  // Windows.
  float fl = floor(v / floorH);
  float fv = v - fl * floorH;
  float cu = mod(u, winSpace);
  float inWin = step(winSpace * 0.5 - winW * 0.5, cu) * step(cu, winSpace * 0.5 + winW * 0.5) * step(winBottom, fv) * step(fv, winTop);
  // Commercial ground floor storefront glass.
  if ((kind == 2.0 || kind == 3.0) && v < 3.4) {
    float pane = step(0.4, v) * step(v, 3.0) * step(0.15, fract(u / 2.4)) ;
    inWin = max(inWin * 0.0, pane);
  }
  if (kind == 4.0 || kind == 6.0) inWin *= step(fl, 0.5) * step(0.7, kHash(vec2(floor(u / winSpace), kind)));
  float lit = step(0.55, kHash(vec2(floor(u / winSpace) + variant * 13.0, fl))) * u_night;
  vec3 glass = mix(vec3(0.10, 0.13, 0.16), vec3(0.28, 0.33, 0.38), kNoise(vec2(u, v) * 0.5));
  vec3 col = mix(wall, glass, inWin);
  // Window frame/sill shadow.
  m.diffuse = col;
  m.specular = mix(0.03, 0.5, inWin);
  m.shininess = mix(6.0, 60.0, inWin);
  m.emission = inWin * lit * vec3(1.0, 0.78, 0.45) * 0.9;
  return m;
}
`;
