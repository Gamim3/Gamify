export type ShaderPresetId =
  | "plasma-vortex"
  | "neon-tunnel"
  | "solar-mandala"
  | "cyber-grid"
  | "liquid-aurora"
  | "fractal-pulse";

export interface ShaderPreset {
  id: ShaderPresetId;
  name: string;
  shortName: string;
  description: string;
  fragmentSource: string;
}

export interface ShaderUniforms {
  time: number;
  width: number;
  height: number;
  bass: number;
  mid: number;
  treble: number;
  energy: number;
}

export interface WebGL2ShaderRenderer {
  readonly presetId: ShaderPresetId;
  setPreset(presetId: ShaderPresetId): boolean;
  resize(width: number, height: number): void;
  render(uniforms: ShaderUniforms): void;
  dispose(): void;
}

export const SHADER_PRESET_STORAGE_KEY = "gamify_visualizer_shader_preset_v1";

const VERTEX_SHADER_SOURCE = `#version 300 es
precision highp float;
in vec2 a_position;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

const FRAGMENT_HEADER = `#version 300 es
precision highp float;

uniform float u_time;
uniform vec2 u_resolution;
uniform float u_bass;
uniform float u_mid;
uniform float u_treble;
uniform float u_energy;

out vec4 fragColor;

vec3 cosPalette(float t, vec3 a, vec3 b, vec3 c, vec3 d) {
  return a + b * cos(6.28318 * (c * t + d));
}
`;

export const SHADER_PRESETS: ShaderPreset[] = [
  {
    id: "plasma-vortex",
    name: "Plasma Vortex",
    shortName: "Vortex",
    description: "Swirling Spectrum Shader plasma spiral driven by bass pulses.",
    fragmentSource: `${FRAGMENT_HEADER}
void main() {
  vec2 uv = (gl_FragCoord.xy - 0.5 * u_resolution.xy) / max(u_resolution.y, 1.0);
  float r = length(uv);
  float a = atan(uv.y, uv.x);
  float swirl = a + 3.0 * r - u_time * (0.8 + u_bass * 1.6);
  float v = sin(r * (10.0 + u_bass * 8.0) - u_time * 2.4);
  v += cos(swirl * 4.0 + u_mid * 4.0);
  v += sin((uv.x * 6.0 - uv.y * 5.0) + u_time * 1.3);
  float wave = 0.5 + 0.5 * sin(v * 1.4 + u_treble * 3.0);
  vec3 col = cosPalette(
    wave + r * 0.4 + u_time * 0.08,
    vec3(0.42, 0.25, 0.55),
    vec3(0.45, 0.40, 0.45),
    vec3(1.0, 0.85, 0.7),
    vec3(0.10, 0.35, 0.65)
  );
  col *= (0.55 + 0.75 * u_energy) * smoothstep(1.6, 0.08, r);
  fragColor = vec4(col, 1.0);
}
`,
  },
  {
    id: "neon-tunnel",
    name: "Neon Tunnel",
    shortName: "Tunnel",
    description: "Hyperspace neon warp rings accelerating on low-end beats.",
    fragmentSource: `${FRAGMENT_HEADER}
void main() {
  vec2 uv = (gl_FragCoord.xy - 0.5 * u_resolution.xy) / max(u_resolution.y, 1.0);
  float r = max(length(uv), 0.001);
  float a = atan(uv.y, uv.x);
  float depth = 0.45 / r + u_time * (1.2 + u_bass * 2.2);
  float rings = abs(sin(depth * 6.0));
  float spokes = abs(cos(a * 6.0 + u_time * 0.7 + u_mid * 2.5));
  float glow = pow(0.08 / max(rings * 0.45 + 0.04, 0.02), 1.25);
  glow += pow(0.06 / max(spokes * 0.6 + 0.05, 0.03), 1.1) * (0.4 + u_treble);
  vec3 col = cosPalette(
    depth * 0.12 + u_mid * 0.35,
    vec3(0.18, 0.22, 0.42),
    vec3(0.50, 0.42, 0.52),
    vec3(1.0, 1.0, 0.8),
    vec3(0.55, 0.20, 0.85)
  );
  col *= glow * (0.32 + u_energy * 0.55) * smoothstep(0.02, 0.22, r);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`,
  },
  {
    id: "solar-mandala",
    name: "Solar Mandala",
    shortName: "Mandala",
    description: "Kaleidoscopic golden petals blooming with harmonic mids.",
    fragmentSource: `${FRAGMENT_HEADER}
void main() {
  vec2 uv = (gl_FragCoord.xy - 0.5 * u_resolution.xy) / max(u_resolution.y, 1.0);
  float r = length(uv);
  float a = atan(uv.y, uv.x);
  float petals = 8.0;
  float fold = abs(fract((a / 6.28318) * petals + u_time * 0.08) - 0.5) * 2.0;
  float ring = sin(r * (14.0 + u_bass * 10.0) - u_time * 2.2 + fold * 4.0);
  float shimmer = cos(fold * 12.0 - r * 8.0 + u_treble * 5.0);
  float intensity = smoothstep(-0.2, 0.95, ring * 0.6 + shimmer * 0.4);
  vec3 col = cosPalette(
    r * 0.85 + intensity * 0.35 + u_mid * 0.25,
    vec3(0.55, 0.32, 0.18),
    vec3(0.45, 0.38, 0.32),
    vec3(1.0, 0.9, 0.6),
    vec3(0.02, 0.18, 0.45)
  );
  col *= (0.4 + 0.85 * intensity) * (0.6 + u_energy * 0.7) * smoothstep(1.4, 0.05, r);
  fragColor = vec4(col, 1.0);
}
`,
  },
  {
    id: "cyber-grid",
    name: "Cyber Grid",
    shortName: "Grid",
    description: "Synthwave horizon grid with audio-reactive bass ripples.",
    fragmentSource: `${FRAGMENT_HEADER}
void main() {
  vec2 uv = (gl_FragCoord.xy - 0.5 * u_resolution.xy) / max(u_resolution.y, 1.0);
  float horizon = 0.08 + u_bass * 0.05;
  vec3 col = vec3(0.03, 0.02, 0.08);
  if (uv.y < horizon) {
    float z = 0.35 / max(horizon - uv.y, 0.015);
    float x = uv.x * z;
    float wave = sin(x * 1.5 + u_time * 2.0) * u_mid * 0.25;
    float gx = abs(fract(x + wave) - 0.5);
    float gz = abs(fract(z - u_time * (1.8 + u_bass * 2.0)) - 0.5);
    float line = smoothstep(0.06, 0.0, min(gx, gz));
    float fade = exp(-z * 0.14);
    vec3 gridCol = mix(vec3(0.15, 0.85, 0.98), vec3(0.95, 0.22, 0.78), clamp(u_treble * 1.2, 0.0, 1.0));
    col += gridCol * line * fade * (0.75 + u_energy * 0.9);
  } else {
    float sunDist = length(uv - vec2(0.0, horizon + 0.16));
    float sun = smoothstep(0.24 + u_bass * 0.04, 0.20 + u_bass * 0.04, sunDist);
    float scan = 0.75 + 0.25 * sin(uv.y * 90.0 - u_time * 4.0);
    vec3 sunCol = mix(vec3(1.0, 0.25, 0.58), vec3(1.0, 0.78, 0.22), clamp((uv.y - horizon) * 3.0, 0.0, 1.0));
    col += sunCol * sun * scan * (0.8 + u_energy * 0.4);
  }
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`,
  },
  {
    id: "liquid-aurora",
    name: "Liquid Aurora",
    shortName: "Aurora",
    description: "Silk-like northern lights ribbons undulating with spectral energy.",
    fragmentSource: `${FRAGMENT_HEADER}
void main() {
  vec2 uv = gl_FragCoord.xy / max(u_resolution.xy, vec2(1.0));
  vec2 p = uv * 2.0 - 1.0;
  p.x *= u_resolution.x / max(u_resolution.y, 1.0);
  float acc = 0.0;
  for (int i = 1; i <= 4; i++) {
    float fi = float(i);
    float offset = sin(p.x * (1.4 * fi) + u_time * (0.45 * fi) + u_mid * 2.2) * (0.28 + u_bass * 0.24);
    float ribbon = exp(-abs(p.y - offset) * (5.0 + fi * 1.5));
    acc += ribbon / fi;
  }
  vec3 col = cosPalette(
    p.x * 0.25 + acc * 0.45 + u_time * 0.06,
    vec3(0.10, 0.30, 0.36),
    vec3(0.28, 0.48, 0.44),
    vec3(0.9, 1.0, 0.8),
    vec3(0.22, 0.55, 0.75)
  );
  col *= acc * (0.65 + u_energy * 0.9 + u_treble * 0.35);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`,
  },
  {
    id: "fractal-pulse",
    name: "Fractal Pulse",
    shortName: "Fractal",
    description: "Iterative folded geometry pulsing to transients and treble.",
    fragmentSource: `${FRAGMENT_HEADER}
void main() {
  vec2 uv = (gl_FragCoord.xy - 0.5 * u_resolution.xy) / max(u_resolution.y, 1.0);
  vec2 uv0 = uv;
  vec3 finalCol = vec3(0.0);
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    uv = fract(uv * (1.55 + u_bass * 0.25)) - 0.5;
    float d = length(uv) * exp(-length(uv0));
    vec3 col = cosPalette(
      length(uv0) + fi * 0.35 + u_time * 0.22 + u_mid * 0.3,
      vec3(0.35, 0.28, 0.52),
      vec3(0.45, 0.42, 0.48),
      vec3(1.0, 0.95, 0.85),
      vec3(0.26, 0.42, 0.68)
    );
    d = sin(d * (8.0 + u_treble * 4.0) + u_time * 1.4) / 8.0;
    d = abs(d);
    d = pow(0.014 / max(d, 0.004), 1.15);
    finalCol += col * d * (0.28 + u_energy * 0.45);
  }
  fragColor = vec4(clamp(finalCol, 0.0, 1.0), 1.0);
}
`,
  },
];

export const SHADER_PRESET_IDS: ShaderPresetId[] = SHADER_PRESETS.map((p) => p.id);

export function getShaderPreset(id: string): ShaderPreset {
  return SHADER_PRESETS.find((p) => p.id === id) ?? SHADER_PRESETS[0];
}

export function loadSavedShaderPreset(): ShaderPresetId {
  try {
    if (typeof localStorage === "undefined") return SHADER_PRESETS[0].id;
    const saved = localStorage.getItem(SHADER_PRESET_STORAGE_KEY);
    if (saved && SHADER_PRESET_IDS.includes(saved as ShaderPresetId)) {
      return saved as ShaderPresetId;
    }
  } catch {
    // ignore
  }
  return SHADER_PRESETS[0].id;
}

export function saveShaderPreset(id: ShaderPresetId): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(SHADER_PRESET_STORAGE_KEY, id);
    }
  } catch {
    // ignore
  }
}

/**
 * Compute normalized [0..1] bass, mid, treble, and overall energy uniforms from FFT data,
 * falling back to gentle synthetic breathing when paused or without live FFT.
 */
export function extractAudioUniforms(
  freqData: Uint8Array | null | undefined,
  isPlaying: boolean,
  phase: number
): { bass: number; mid: number; treble: number; energy: number } {
  const hasLiveSignal = Boolean(isPlaying && freqData && freqData.some((v) => v > 2));
  if (hasLiveSignal && freqData && freqData.length > 0) {
    const len = freqData.length;
    const bassEnd = Math.max(1, Math.floor(len * 0.15));
    const midEnd = Math.max(bassEnd + 1, Math.floor(len * 0.5));
    const trebleEnd = Math.max(midEnd + 1, Math.floor(len * 0.85));

    const avgBand = (start: number, end: number): number => {
      let sum = 0;
      let count = 0;
      for (let i = start; i < end && i < len; i++) {
        sum += freqData[i];
        count++;
      }
      return count > 0 ? Math.min(1, Math.max(0, sum / (count * 255))) : 0;
    };

    const bass = avgBand(0, bassEnd);
    const mid = avgBand(bassEnd, midEnd);
    const treble = avgBand(midEnd, trebleEnd);
    const energy = Math.min(1, bass * 0.45 + mid * 0.35 + treble * 0.2);
    return { bass, mid, treble, energy };
  }

  if (isPlaying) {
    const bass = 0.32 + 0.28 * Math.abs(Math.sin(phase * 1.15));
    const mid = 0.28 + 0.24 * Math.abs(Math.sin(phase * 1.7 + 1.1));
    const treble = 0.22 + 0.22 * Math.abs(Math.cos(phase * 2.3 + 0.5));
    const energy = Math.min(1, bass * 0.45 + mid * 0.35 + treble * 0.2);
    return { bass, mid, treble, energy };
  }

  const idle = 0.12 + 0.06 * Math.sin(phase * 0.8);
  return { bass: idle, mid: idle * 0.9, treble: idle * 0.8, energy: idle };
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function linkProgram(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  fragmentSource: string
): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  if (!vs) return null;
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  if (!fs) {
    gl.deleteShader(vs);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

/**
 * Safely initialize a WebGL2 fullscreen fragment shader renderer.
 * Returns `null` if WebGL2 is unavailable or shader compilation fails.
 */
export function initWebGL2ShaderRenderer(
  canvas: HTMLCanvasElement,
  initialPresetId: ShaderPresetId = "plasma-vortex"
): WebGL2ShaderRenderer | null {
  let gl: WebGL2RenderingContext | null = null;
  try {
    gl = canvas.getContext("webgl2", {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "low-power",
      preserveDrawingBuffer: false,
    });
  } catch {
    return null;
  }

  if (!gl) return null;

  const quadBuffer = gl.createBuffer();
  if (!quadBuffer) return null;

  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW
  );

  let currentPresetId: ShaderPresetId = getShaderPreset(initialPresetId).id;
  let program: WebGLProgram | null = null;
  let locs: {
    pos: number;
    time: WebGLUniformLocation | null;
    resolution: WebGLUniformLocation | null;
    bass: WebGLUniformLocation | null;
    mid: WebGLUniformLocation | null;
    treble: WebGLUniformLocation | null;
    energy: WebGLUniformLocation | null;
  } | null = null;

  const loadPreset = (presetId: ShaderPresetId): boolean => {
    if (!gl) return false;
    const preset = getShaderPreset(presetId);
    const nextProgram = linkProgram(gl, VERTEX_SHADER_SOURCE, preset.fragmentSource);
    if (!nextProgram) return false;
    if (program) {
      gl.deleteProgram(program);
    }
    program = nextProgram;
    currentPresetId = preset.id;
    locs = {
      pos: gl.getAttribLocation(program, "a_position"),
      time: gl.getUniformLocation(program, "u_time"),
      resolution: gl.getUniformLocation(program, "u_resolution"),
      bass: gl.getUniformLocation(program, "u_bass"),
      mid: gl.getUniformLocation(program, "u_mid"),
      treble: gl.getUniformLocation(program, "u_treble"),
      energy: gl.getUniformLocation(program, "u_energy"),
    };
    return true;
  };

  if (!loadPreset(currentPresetId)) {
    gl.deleteBuffer(quadBuffer);
    return null;
  }

  let disposed = false;

  return {
    get presetId() {
      return currentPresetId;
    },
    setPreset(presetId: ShaderPresetId): boolean {
      if (disposed) return false;
      if (presetId === currentPresetId && program) return true;
      return loadPreset(presetId);
    },
    resize(width: number, height: number): void {
      if (disposed || !gl) return;
      gl.viewport(0, 0, Math.max(1, width), Math.max(1, height));
    },
    render(uniforms: ShaderUniforms): void {
      if (disposed || !gl || !program || !locs) return;
      gl.viewport(0, 0, Math.max(1, uniforms.width), Math.max(1, uniforms.height));
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
      if (locs.pos >= 0) {
        gl.enableVertexAttribArray(locs.pos);
        gl.vertexAttribPointer(locs.pos, 2, gl.FLOAT, false, 0, 0);
      }
      if (locs.time) gl.uniform1f(locs.time, uniforms.time);
      if (locs.resolution) gl.uniform2f(locs.resolution, uniforms.width, uniforms.height);
      if (locs.bass) gl.uniform1f(locs.bass, uniforms.bass);
      if (locs.mid) gl.uniform1f(locs.mid, uniforms.mid);
      if (locs.treble) gl.uniform1f(locs.treble, uniforms.treble);
      if (locs.energy) gl.uniform1f(locs.energy, uniforms.energy);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    },
    dispose(): void {
      if (disposed || !gl) return;
      disposed = true;
      if (program) {
        gl.deleteProgram(program);
        program = null;
      }
      gl.deleteBuffer(quadBuffer);
      locs = null;
    },
  };
}
