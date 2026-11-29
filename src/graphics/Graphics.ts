import {
  Cartesian3,
  Cesium3DTileStyle,
  CustomShader,
  CustomShaderMode,
  JulianDate,
  LightingModel,
  PostProcessStage,
  ShadowMode,
  Simon1994PlanetaryPositions,
  Tonemapper,
  Transforms,
  Matrix3,
  UniformType,
  type Cesium3DTileset,
  type Viewer,
} from "cesium";

export type Quality = "low" | "medium" | "high";
const ORDER: Quality[] = ["low", "medium", "high"];

/**
 * Lighting and post-processing: real sun from the clock, HDR + PBR Neutral
 * tone mapping, soft shadows sized for the chase cam, atmosphere, fog,
 * FXAA/MSAA, ambient occlusion (high), bloom at night.
 */
export class Graphics {
  quality: Quality;
  private readonly viewer: Viewer;
  private nightBloom = false;
  grade?: PostProcessStage;
  private readonly buildingShaders: CustomShader[] = [];
  private readonly sunScratch = new Cartesian3();

  constructor(viewer: Viewer) {
    this.viewer = viewer;
    const saved = localStorage.getItem("earthDrive.quality") as Quality | null;
    const url = new URLSearchParams(location.search).get("quality") as Quality | null;
    this.quality = url && ORDER.includes(url) ? url : saved && ORDER.includes(saved) ? saved : "medium";
    const scene = viewer.scene;
    scene.highDynamicRange = true;
    scene.postProcessStages.tonemapper = Tonemapper.PBR_NEUTRAL;
    scene.postProcessStages.exposure = 1.15;
    scene.postProcessStages.fxaa.enabled = true;

    scene.globe.enableLighting = true;
    scene.globe.dynamicAtmosphereLighting = true;
    scene.globe.dynamicAtmosphereLightingFromSun = true;
    scene.globe.showGroundAtmosphere = true;
    scene.globe.lightingFadeOutDistance = 1.0e7;
    scene.globe.nightFadeOutDistance = 1.0e7;
    viewer.terrainShadows = ShadowMode.RECEIVE_ONLY;
    scene.globe.atmosphereLightIntensity = 12;

    if (scene.skyAtmosphere) {
      scene.skyAtmosphere.show = true;
      scene.skyAtmosphere.perFragmentAtmosphere = true;
      scene.skyAtmosphere.atmosphereLightIntensity = 40;
    }
    scene.fog.enabled = true;
    scene.fog.density = 1.6e-4;
    scene.fog.minimumBrightness = 0.08;
    scene.fog.screenSpaceErrorFactor = 2.0;

    const shadowMap = scene.shadowMap;
    viewer.shadows = true;
    shadowMap.softShadows = true;
    shadowMap.darkness = 0.38;
    // Tight single-range shadows sized to the chase cam (cheaper, sharper).
    shadowMap.maximumDistance = 140;
    shadowMap.fadingEnabled = true;

    // Subtle filmic grade: warm highlights, slight vignette and contrast.
    this.grade = <PostProcessStage>scene.postProcessStages.add(
      new PostProcessStage({
        name: "ed_grade",
        fragmentShader: `
          uniform sampler2D colorTexture;
          uniform float u_night;
          uniform float u_golden;
          in vec2 v_textureCoordinates;
          void main() {
            vec4 c = texture(colorTexture, v_textureCoordinates);
            vec3 col = c.rgb;
            float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
            col = mix(vec3(l), col, 1.12);
            col = (col - 0.5) * 1.06 + 0.5;
            col *= vec3(1.02, 1.0, 0.97);
            // Golden hour warmth and night darkening (photogrammetry has baked daylight).
            float warm = u_golden * (1.0 - u_night);
            col = mix(col, col * vec3(1.16, 0.96, 0.74), warm * 0.8);
            float keep = smoothstep(0.82, 0.98, l);
            col = mix(col, col * mix(vec3(0.2, 0.23, 0.32), vec3(1.0), keep), u_night);
            vec2 d = v_textureCoordinates - 0.5;
            col *= 1.0 - dot(d, d) * 0.45;
            out_FragColor = vec4(clamp(col, 0.0, 1.0), c.a);
          }`,
        uniforms: {
          u_night: () => this.nightNow,
          u_golden: () => Math.min(1, Math.max(0, (0.25 - this.sunElev) / 0.22)),
        },
      }),
    );
    this.apply();
    window.addEventListener("keydown", (e) => {
      // O = graphics options (Q is fly-down).
      if (e.code === "KeyO" && !e.repeat && !e.ctrlKey && !e.metaKey) {
        const q = this.cycle();
        this.toast(`Graphics: ${q} — Shift+F toggles FPS`);
      }
      if (e.code === "KeyF" && e.shiftKey && !e.repeat) this.toggleFps();
    });
    viewer.clock.onTick.addEventListener(() => this.tick());
  }

  /** Safe mode after a render error: drop every optional shader/effect. */
  disableOptional(): void {
    const scene = this.viewer.scene;
    scene.postProcessStages.ambientOcclusion.enabled = false;
    scene.postProcessStages.bloom.enabled = false;
    if (this.grade) this.grade.enabled = false;
    for (const t of this.styledTilesets) t.customShader = undefined;
    this.buildingShaders.length = 0;
    this.safeMode = true;
  }
  safeMode = false;
  private readonly styledTilesets: Cesium3DTileset[] = [];

  cycle(): Quality {
    const i = ORDER.indexOf(this.quality);
    this.quality = ORDER[(i + 1) % ORDER.length]!;
    localStorage.setItem("earthDrive.quality", this.quality);
    this.apply();
    return this.quality;
  }

  private apply(): void {
    const scene = this.viewer.scene;
    const q = this.quality;
    // High: 4x MSAA instead of FXAA. Medium/low: FXAA only (cheap).
    scene.msaaSamples = q === "high" ? 4 : 1;
    scene.postProcessStages.fxaa.enabled = q !== "high";
    scene.shadowMap.size = q === "low" ? 1024 : 2048;
    scene.shadowMap.softShadows = q === "high";
    this.viewer.shadows = !new URLSearchParams(location.search).has("noshadows");
    // Render at the device pixel ratio, capped (Retina: 1.5 on high).
    this.viewer.useBrowserRecommendedResolution = false;
    const dpr = window.devicePixelRatio || 1;
    const cap = q === "high" ? 1.5 : q === "medium" ? 1.0 : 0.75;
    this.viewer.resolutionScale = Math.min(dpr, cap) / dpr;
    if (this.googleTiles) this.googleTiles.maximumScreenSpaceError = q === "high" ? 8 : q === "medium" ? 12 : 16;
    const ao = scene.postProcessStages.ambientOcclusion;
    ao.enabled = q === "high";
    ao.uniforms.intensity = 2.2;
    ao.uniforms.bias = 0.1;
    ao.uniforms.lengthCap = 0.26;
    ao.uniforms.stepSize = 1.8;
    ao.uniforms.blurStepSize = 1.0;
    scene.globe.maximumScreenSpaceError = q === "high" ? 1.5 : q === "medium" ? 2 : 3;
    const badge = document.getElementById("quality-badge");
    if (badge) badge.textContent = `Graphics: ${q} (Q)`;
  }

  /** 0 at full day, 1 at night (sun below the horizon). */
  nightFactor(): number {
    const scene = this.viewer.scene;
    const sun = Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame(
      this.viewer.clock.currentTime,
      this.sunScratch,
    );
    const icrfToFixed = Transforms.computeIcrfToFixedMatrix(this.viewer.clock.currentTime) ??
      Transforms.computeTemeToPseudoFixedMatrix(this.viewer.clock.currentTime, new Matrix3());
    const sunFixed = Matrix3.multiplyByVector(icrfToFixed, sun, new Cartesian3());
    const cam = scene.camera.positionWC;
    const up = scene.globe.ellipsoid.geodeticSurfaceNormal(cam, new Cartesian3());
    const toSun = Cartesian3.normalize(Cartesian3.subtract(sunFixed, cam, new Cartesian3()), new Cartesian3());
    const elev = Cartesian3.dot(up, toSun); // sin(sun elevation)
    this.sunElev = elev;
    return Math.min(1, Math.max(0, (0.05 - elev) / 0.15));
  }

  private tick(): void {
    const night = this.nightFactor();
    this.nightNow = night;
    const scene = this.viewer.scene;
    for (const s of this.buildingShaders) s.setUniform("u_night", night);
    if (this.googleTiles && this.googleTiles.style) this.googleTiles.style = undefined;
    const wantBloom = night > 0.5 && this.quality !== "low" && !this.safeMode;
    if (wantBloom !== this.nightBloom) {
      this.nightBloom = wantBloom;
      const bloom = scene.postProcessStages.bloom;
      bloom.enabled = wantBloom;
      bloom.uniforms.glowOnly = false;
      bloom.uniforms.contrast = 160;
      bloom.uniforms.brightness = -0.25;
      bloom.uniforms.delta = 1.0;
      bloom.uniforms.sigma = 2.5;
      bloom.uniforms.stepSize = 1.2;
    }
    scene.postProcessStages.exposure = 1.15 + night * 0.9;
    scene.fog.density = 1.6e-4 + night * 0.6e-4;
    void JulianDate;
  }

  /**
   * Google Photorealistic 3D Tiles are unlit photogrammetry (sun baked in).
   * Cast/receive real-time shadows and dim/warm them with the real sun so
   * night and dusk read correctly.
   */
  styleGoogleTiles(tileset: Cesium3DTileset): void {
    // Receive only: the photogrammetry has baked shadows; casting from every
    // tile is expensive and self-shadows the coarse meshes. The car still
    // casts onto the road.
    tileset.shadows = ShadowMode.RECEIVE_ONLY;
    this.googleTiles = tileset;
    this.apply();
  }

  private toastEl?: HTMLElement;
  private toastTimer = 0;
  toast(text: string): void {
    if (!this.toastEl) {
      this.toastEl = document.createElement("div");
      this.toastEl.className = "ed-toast";
      document.body.appendChild(this.toastEl);
    }
    this.toastEl.textContent = text;
    this.toastEl.hidden = false;
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => { if (this.toastEl) this.toastEl.hidden = true; }, 2500);
  }

  /** FPS counter (Shift+F). */
  toggleFps(): void {
    this.viewer.scene.debugShowFramesPerSecond = !this.viewer.scene.debugShowFramesPerSecond;
  }
  private googleTiles?: Cesium3DTileset;
  nightNow = 0;
  sunElev = 1;
  private lastTileTint = -1;

  /** Dim/warm the unlit photogrammetry with the real sun (style color multiplies texture). */
  tintGoogleTiles(night: number): void {
    const t = this.googleTiles;
    if (!t) return;
    // Golden hour: sun below ~14 degrees warms and softens the baked daylight.
    const golden = Math.min(1, Math.max(0, (0.25 - this.sunElev) / 0.22));
    const q = Math.round(night * 20) / 20;
    const gq = Math.round(golden * 20) / 20;
    const key = q * 100 + gq;
    if (key === this.lastTileTint) return;
    this.lastTileTint = key;
    if (q <= 0 && gq <= 0) {
      t.style = undefined;
      return;
    }
    const dusk = Math.max(gq * (1 - q), Math.min(1, q * 2) * (1 - Math.min(1, Math.max(0, (q - 0.5) * 2))));
    const k = (1 - 0.82 * q) * (1 - 0.12 * gq);
    const r = Math.min(1, k * (1 + 0.1 * dusk));
    const g = k * (1 - 0.14 * dusk) * (1 - 0.1 * q);
    const b = Math.min(1, k * (1 - 0.32 * dusk) * (1 + 0.25 * q));
    t.style = new Cesium3DTileStyle({ color: `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, 1.0)` });
  }

  /** Realistic look for Cesium OSM Buildings: facade colors by type, windows, shadows. */
  styleBuildings(tileset: Cesium3DTileset): void {
    tileset.shadows = ShadowMode.ENABLED;
    tileset.style = new Cesium3DTileStyle({
      color: {
        conditions: [
          ["${feature['building']} === 'apartments' || ${feature['building']} === 'residential'", "color('#9a5b45')"],
          ["${feature['building']} === 'house' || ${feature['building']} === 'detached' || ${feature['building']} === 'semidetached_house'", "color('#d8cdb8')"],
          ["${feature['building']} === 'commercial' || ${feature['building']} === 'office' || ${feature['building']} === 'retail'", "color('#9fb0bd')"],
          ["${feature['building']} === 'industrial' || ${feature['building']} === 'warehouse'", "color('#a9a9a2')"],
          ["${feature['building']} === 'church' || ${feature['building']} === 'cathedral' || ${feature['building']} === 'chapel'", "color('#c9bba1')"],
          ["${feature['building']} === 'school' || ${feature['building']} === 'university' || ${feature['building']} === 'hospital'", "color('#b9876a')"],
          ["${feature['building']} === 'garage' || ${feature['building']} === 'garages' || ${feature['building']} === 'shed'", "color('#a39a8c')"],
          ["true", "color('#c3bcb0')"],
        ],
      },
    });
    const shader = new CustomShader({
      mode: CustomShaderMode.MODIFY_MATERIAL,
      lightingModel: LightingModel.PBR,
      uniforms: { u_night: { type: UniformType.FLOAT, value: 0 } },
      fragmentShaderText: `
        float edHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
          vec3 p = fsInput.attributes.positionMC;
          vec3 n = normalize(cross(dFdx(p), dFdy(p)));
          vec3 upMC = normalize(mat3(czm_inverseModel) * normalize(fsInput.attributes.positionWC));
          float ndu = dot(n, upMC);
          vec3 base = material.diffuse;
          if (abs(ndu) > 0.6) {
            // Roofs: darker membrane / shingles.
            material.diffuse = base * 0.55 + vec3(0.03);
            material.roughness = 0.9;
            material.specular = vec3(0.03);
            return;
          }
          vec3 t = normalize(cross(upMC, n));
          float h = dot(p, upMC);
          float u = dot(p, t);
          float floorH = 3.6;
          float bayW = 3.0;
          vec2 cell = vec2(floor(u / bayW), floor(h / floorH));
          vec2 f = vec2(fract(u / bayW), fract(h / floorH));
          float win = step(0.18, f.x) * step(f.x, 0.82) * step(0.28, f.y) * step(f.y, 0.86);
          float aa = 1.0;
          float rnd = edHash(cell + floor(p.xy * 0.0));
          vec3 wall = base * (0.92 + 0.12 * edHash(cell * 0.37));
          // Floor bands
          float band = 1.0 - step(0.06, f.y);
          wall *= 1.0 - 0.18 * band;
          vec3 glass = mix(vec3(0.05, 0.07, 0.09), vec3(0.32, 0.38, 0.44), 0.35 + 0.3 * rnd);
          material.diffuse = mix(wall, glass, win * aa);
          material.roughness = mix(0.85, 0.08, win);
          material.specular = mix(vec3(0.04), vec3(0.5), win);
          float lit = step(0.55, edHash(cell + 7.0)) * win * u_night;
          material.emissive = vec3(1.0, 0.78, 0.45) * lit * (0.6 + 0.6 * rnd);
        }`,
    });
    tileset.customShader = shader;
    this.buildingShaders.push(shader);
    this.styledTilesets.push(tileset);
  }
}
