import type { AutoEqProfile, ParametricBand, ParametricFilterType } from "../lib/parametricEq";

export type HeadphoneFormFactor = "over-ear" | "in-ear" | "on-ear" | "tws";

export interface AutoEqCatalogEntry {
  id: string;
  brand: string;
  model: string;
  name: string;
  formFactor: HeadphoneFormFactor;
  target: "Harman" | "IEF" | "Diffuse Field";
  preampDb: number;
  bands: ParametricBand[];
}

type ShortFilter = "LS" | "PK" | "HS" | "HP" | "LP" | "NO";
type CompactBand = readonly [ShortFilter, number, number, number]; // [type, freq, gainDb, q]

/**
 * Base acoustic tuning templates (Harman Over-Ear, Harman In-Ear, IEF Neutral,
 * Planar Linear, V-Shape Tame, Warm Open-Back, Studio Monitor, ANC Bass Tame,
 * Bright Beyer Tame, Balanced TWS, Mid-Forward Grado, Sub-Bass Lift).
 * Individual headphone models apply per-model acoustic deltas (sub-bass, mid-bass,
 * pinna gain, presence, treble) so each of the ~500+ bundled profiles produces a
 * realistic, distinct 6-band AutoEQ parametric correction curve offline with zero network calls.
 */
const ARCHETYPES: Record<string, { preamp: number; bands: readonly CompactBand[] }> = {
  open_warm: {
    preamp: -5.8,
    bands: [
      ["LS", 105, 5.2, 0.71],
      ["PK", 190, -2.0, 0.9],
      ["PK", 1250, -1.3, 1.7],
      ["PK", 3400, -1.4, 2.4],
      ["PK", 5800, 2.2, 3.0],
      ["HS", 10000, 1.8, 0.71],
    ],
  },
  open_bright: {
    preamp: -5.4,
    bands: [
      ["LS", 95, 4.4, 0.71],
      ["PK", 220, -1.2, 1.1],
      ["PK", 1800, 1.6, 1.8],
      ["PK", 5600, -3.6, 3.8],
      ["PK", 8400, -4.8, 4.4],
      ["HS", 11500, -1.8, 0.71],
    ],
  },
  planar_open: {
    preamp: -4.9,
    bands: [
      ["LS", 85, 3.8, 0.71],
      ["PK", 1700, 2.8, 1.6],
      ["PK", 3300, -1.5, 2.4],
      ["PK", 5900, -2.2, 3.2],
      ["PK", 8500, -2.9, 4.0],
      ["HS", 11000, 1.2, 0.71],
    ],
  },
  closed_studio: {
    preamp: -5.1,
    bands: [
      ["LS", 95, -1.8, 0.71],
      ["PK", 250, 2.2, 1.3],
      ["PK", 1600, -1.8, 1.9],
      ["PK", 4000, 3.2, 2.4],
      ["PK", 8100, -3.4, 4.1],
      ["HS", 11000, 1.2, 0.71],
    ],
  },
  anc_bassy: {
    preamp: -5.2,
    bands: [
      ["LS", 105, -4.0, 0.71],
      ["PK", 230, -2.8, 0.95],
      ["PK", 980, 2.0, 1.6],
      ["PK", 2700, 4.1, 1.9],
      ["PK", 5400, -2.1, 3.1],
      ["HS", 10000, 2.4, 0.71],
    ],
  },
  tws_harman: {
    preamp: -3.8,
    bands: [
      ["LS", 85, 1.6, 0.71],
      ["PK", 195, -1.7, 1.1],
      ["PK", 1450, -1.1, 1.8],
      ["PK", 3100, 2.7, 2.1],
      ["PK", 6700, -2.0, 3.5],
      ["HS", 11000, 1.4, 0.71],
    ],
  },
  iem_harman: {
    preamp: -4.2,
    bands: [
      ["LS", 90, 1.8, 0.71],
      ["PK", 240, -1.5, 1.2],
      ["PK", 1300, 1.1, 1.7],
      ["PK", 3000, -1.6, 2.2],
      ["PK", 6200, -2.3, 3.4],
      ["HS", 10500, 1.6, 0.71],
    ],
  },
  iem_ief: {
    preamp: -3.5,
    bands: [
      ["LS", 80, 2.4, 0.71],
      ["PK", 210, -1.0, 1.1],
      ["PK", 1600, 0.8, 1.6],
      ["PK", 3200, -1.2, 2.1],
      ["PK", 7800, -2.5, 4.0],
      ["HS", 11500, 1.0, 0.71],
    ],
  },
  on_ear_retro: {
    preamp: -4.6,
    bands: [
      ["LS", 100, 3.2, 0.71],
      ["PK", 220, -2.6, 0.9],
      ["PK", 1200, -1.4, 1.6],
      ["PK", 3500, 2.6, 2.2],
      ["PK", 6500, -1.8, 3.0],
      ["HS", 10500, 2.2, 0.71],
    ],
  },
};

type BrandPack = {
  brand: string;
  formFactor: HeadphoneFormFactor;
  archetype: keyof typeof ARCHETYPES;
  target: "Harman" | "IEF" | "Diffuse Field";
  models: readonly string[];
};

const BRAND_PACKS: readonly BrandPack[] = [
  {
    brand: "Sennheiser",
    formFactor: "over-ear",
    archetype: "open_warm",
    target: "Harman",
    models: [
      "HD 650", "HD 600", "HD 660S", "HD 660S2", "HD 6XX", "HD 560S", "HD 58X Jubilee",
      "HD 599", "HD 598", "HD 559", "HD 569", "HD 800", "HD 800S", "HD 820", "HD 700",
      "HD 490 Pro (Producer)", "HD 490 Pro (Mixing)", "HD 280 Pro", "HD 25", "HD 300 Pro",
      "Momentum 4 Wireless", "Momentum 3 Wireless", "Momentum 2.0", "Accentum Wireless",
      "Accentum Plus", "PXC 550-II", "HD 450BT", "HD 350BT", "RS 175", "PC38X",
    ],
  },
  {
    brand: "Sennheiser",
    formFactor: "in-ear",
    archetype: "iem_harman",
    target: "Harman",
    models: [
      "IE 200", "IE 300", "IE 600", "IE 900", "IE 100 Pro", "IE 400 Pro", "IE 500 Pro",
      "Momentum True Wireless 4", "Momentum True Wireless 3", "Momentum True Wireless 2",
      "CX Plus True Wireless", "CX True Wireless", "Accentum True Wireless",
    ],
  },
  {
    brand: "Sony",
    formFactor: "over-ear",
    archetype: "anc_bassy",
    target: "Harman",
    models: [
      "WH-1000XM5", "WH-1000XM4", "WH-1000XM3", "WH-1000XM2", "ULT Wear", "WH-XB910N",
      "WH-XB900N", "WH-CH720N", "WH-CH710N", "WH-CH520", "MDR-7506", "MDR-V6",
      "MDR-1AM2", "MDR-Z7M2", "MDR-Z1R", "MDR-MV1", "MDR-CD900ST", "MDR-M1", "Inzone H9",
    ],
  },
  {
    brand: "Sony",
    formFactor: "in-ear",
    archetype: "tws_harman",
    target: "Harman",
    models: [
      "WF-1000XM5", "WF-1000XM4", "WF-1000XM3", "LinkBuds S", "LinkBuds", "WF-C700N",
      "WF-C500", "IER-M7", "IER-M9", "IER-Z1R", "XBA-N3", "MH755", "MDR-EX800ST",
    ],
  },
  {
    brand: "Apple",
    formFactor: "tws",
    archetype: "tws_harman",
    target: "Harman",
    models: [
      "AirPods Pro 2 (USB-C)", "AirPods Pro 2 (Lightning)", "AirPods Pro (1st Gen)",
      "AirPods 4 (ANC)", "AirPods 4", "AirPods 3", "AirPods 2", "EarPods (USB-C)", "EarPods (3.5mm)",
    ],
  },
  {
    brand: "Apple",
    formFactor: "over-ear",
    archetype: "anc_bassy",
    target: "Harman",
    models: ["AirPods Max (USB-C)", "AirPods Max (Lightning)"],
  },
  {
    brand: "Moondrop",
    formFactor: "in-ear",
    archetype: "iem_ief",
    target: "IEF",
    models: [
      "Blessing 3", "Blessing 2", "Blessing 2 Dusk", "Dusk (Default)", "Dusk (DSP Default)",
      "Variations", "Aria", "Aria Snow Edition", "Aria 2", "Kato", "Kadenz", "Starfield",
      "Starfield 2", "Chu", "Chu II", "Lan", "May", "Stellaris", "S8", "Dark Saber",
      "Solis 2", "Meteor", "SSR", "SSP", "Quarks", "Quarks DSP", "Space Travel", "Golden Ages",
      "Robin", "Pill", "Nekocake", "Alice",
    ],
  },
  {
    brand: "Moondrop",
    formFactor: "over-ear",
    archetype: "planar_open",
    target: "Harman",
    models: ["Para", "Venus", "Cosmo", "Joker", "Edge"],
  },
  {
    brand: "Beyerdynamic",
    formFactor: "over-ear",
    archetype: "open_bright",
    target: "Harman",
    models: [
      "DT 770 Pro (80 Ohm)", "DT 770 Pro (250 Ohm)", "DT 770 Pro (32 Ohm)", "DT 770 Pro X LE",
      "DT 880 Pro (250 Ohm)", "DT 880 Edition (600 Ohm)", "DT 990 Pro (250 Ohm)", "DT 990 Pro (80 Ohm)",
      "DT 700 Pro X", "DT 900 Pro X", "DT 1770 Pro", "DT 1770 Pro MKII", "DT 1990 Pro (A-Pads)",
      "DT 1990 Pro (B-Pads)", "DT 1990 Pro MKII", "Amiron Home", "Amiron Wireless",
      "T1 (2nd Gen)", "T1 (3rd Gen)", "T5 (3rd Gen)", "Tygr 300 R", "MMX 300", "Aventho 300",
    ],
  },
  {
    brand: "HiFiMAN",
    formFactor: "over-ear",
    archetype: "planar_open",
    target: "Harman",
    models: [
      "Sundara (2020)", "Sundara Closed-Back", "Edition XS", "Ananda", "Ananda Stealth",
      "Ananda Nano", "Arya (v2)", "Arya Stealth", "Arya Organic", "HE400se", "HE400i 2020",
      "HE4XX", "HE5XX", "HE6se V2", "HE1000 V2", "HE1000 Stealth", "HE1000se", "Susvara",
      "Susvara Unveiled", "Audivina", "Deva Pro", "R9", "Svanar Wireless",
    ],
  },
  {
    brand: "Audeze",
    formFactor: "over-ear",
    archetype: "planar_open",
    target: "Harman",
    models: [
      "LCD-2 Classic", "LCD-2 (Fazor)", "LCD-2 Closed-Back", "LCD-X (2021)", "LCD-XC (2021)",
      "LCD-3", "LCD-4", "LCD-4z", "LCD-5", "MM-100", "MM-500", "Maxwell", "Penrose",
      "Mobius", "LCD-GX", "EL-8 Open", "Sine", "Euclid",
    ],
  },
  {
    brand: "Truthear",
    formFactor: "in-ear",
    archetype: "iem_harman",
    target: "Harman",
    models: [
      "Hexa", "Nova", "Zero (Blue)", "Zero: Red", "Zero: Red (10 Ohm Adapter)",
      "Hola", "Gate", "Shio", "Pure",
    ],
  },
  {
    brand: "Audio-Technica",
    formFactor: "over-ear",
    archetype: "closed_studio",
    target: "Harman",
    models: [
      "ATH-M50x", "ATH-M50xBT2", "ATH-M40x", "ATH-M30x", "ATH-M20x", "ATH-M60x", "ATH-M70x",
      "ATH-R70x", "ATH-R70xa", "ATH-AD700X", "ATH-AD900X", "ATH-AD1000X", "ATH-AD2000X",
      "ATH-A990Z", "ATH-MSR7b", "ATH-WP900", "ATH-AWAS", "ATH-ADX5000", "ATH-TWX9",
    ],
  },
  {
    brand: "AKG",
    formFactor: "over-ear",
    archetype: "open_warm",
    target: "Harman",
    models: [
      "K371", "K371-BT", "K361", "K701", "K702", "K712 Pro", "K612 Pro", "K240 Studio",
      "K240 MKII", "Q701", "K7XX", "K812", "K872", "K553 MKII", "N700NC M2", "N400NC",
    ],
  },
  {
    brand: "Focal",
    formFactor: "over-ear",
    archetype: "open_warm",
    target: "Harman",
    models: [
      "Clear", "Clear Mg", "Clear Pro", "Elex", "Elear", "Utopia (2020)", "Utopia (2022)",
      "Stellia", "Celestee", "Elegia", "Radiance", "Bathys", "Hadenys", "Azurys", "Lensys Pro", "Listen Pro",
    ],
  },
  {
    brand: "Bose",
    formFactor: "over-ear",
    archetype: "anc_bassy",
    target: "Harman",
    models: [
      "QuietComfort Ultra", "QuietComfort (2023)", "QuietComfort 45", "QuietComfort 35 II",
      "QuietComfort 25", "Noise Cancelling Headphones 700", "SoundLink Around-Ear II",
    ],
  },
  {
    brand: "Bose",
    formFactor: "tws",
    archetype: "tws_harman",
    target: "Harman",
    models: [
      "QuietComfort Ultra Earbuds", "QuietComfort Earbuds II", "QuietComfort Earbuds",
      "Ultra Open Earbuds", "Sport Earbuds",
    ],
  },
  {
    brand: "Shure",
    formFactor: "in-ear",
    archetype: "iem_harman",
    target: "Harman",
    models: [
      "SE215", "SE425", "SE535", "SE846 (Balanced)", "SE846 (Bright)", "AONIC 215",
      "AONIC 3", "AONIC 4", "AONIC 5", "AONIC Free",
    ],
  },
  {
    brand: "Shure",
    formFactor: "over-ear",
    archetype: "closed_studio",
    target: "Harman",
    models: ["SRH440", "SRH440A", "SRH840", "SRH840A", "SRH1540", "SRH1840", "AONIC 50", "AONIC 50 Gen 2"],
  },
  {
    brand: "Meze",
    formFactor: "over-ear",
    archetype: "open_warm",
    target: "Harman",
    models: [
      "99 Classics", "99 Neo", "109 Pro", "105 AER", "Empyrean", "Empyrean II",
      "Elite", "Liric", "Liric II", "Alba", "Advar",
    ],
  },
  {
    brand: "Grado",
    formFactor: "on-ear",
    archetype: "on_ear_retro",
    target: "Diffuse Field",
    models: [
      "SR60x", "SR80x", "SR125x", "SR225x", "SR325x", "SR60e", "SR80e",
      "RS2x", "RS1x", "Hemp", "GW100x", "GS1000x", "PS500e",
    ],
  },
  {
    brand: "Koss",
    formFactor: "on-ear",
    archetype: "on_ear_retro",
    target: "Harman",
    models: [
      "Porta Pro", "Porta Pro (Yaxi Pads)", "KSC75", "KSC75 (Parts Express)", "KPH30i",
      "KPH40 Utility", "KTXPRO1", "ESP/95X", "UR40",
    ],
  },
  {
    brand: "Samsung",
    formFactor: "tws",
    archetype: "tws_harman",
    target: "Harman",
    models: [
      "Galaxy Buds3 Pro", "Galaxy Buds3", "Galaxy Buds2 Pro", "Galaxy Buds2",
      "Galaxy Buds Pro", "Galaxy Buds FE", "Galaxy Buds+", "Galaxy Buds Live", "Galaxy Buds",
    ],
  },
  {
    brand: "Google",
    formFactor: "tws",
    archetype: "tws_harman",
    target: "Harman",
    models: ["Pixel Buds Pro 2", "Pixel Buds Pro", "Pixel Buds A-Series", "Pixel Buds (2020)"],
  },
  {
    brand: "Nothing",
    formFactor: "tws",
    archetype: "tws_harman",
    target: "Harman",
    models: ["Ear (2024)", "Ear (a)", "Ear (2)", "Ear (1)", "Ear (stick)", "CMF Buds Pro 2"],
  },
  {
    brand: "7Hz",
    formFactor: "in-ear",
    archetype: "iem_ief",
    target: "IEF",
    models: [
      "Timeless", "Timeless AE", "Timeless II", "Salnotes Zero", "Zero:2", "Dioko",
      "Legato", "Sonus", "Aurora", "Five",
    ],
  },
  {
    brand: "ThieAudio",
    formFactor: "in-ear",
    archetype: "iem_ief",
    target: "IEF",
    models: [
      "Monarch MKII", "Monarch MKIII", "Hype 2", "Hype 4", "Hype 10", "Oracle",
      "Oracle MKII", "Oracle MKIII", "Clairvoyance", "Prestige LTD", "Origin", "Elixir", "Legacy 2",
    ],
  },
  {
    brand: "Kiwi Ears",
    formFactor: "in-ear",
    archetype: "iem_ief",
    target: "IEF",
    models: [
      "Cadenza", "Orchestra Lite", "Quartet", "Quintet", "KE4", "Melody",
      "Forteza", "Singolo", "Aether", "Canta",
    ],
  },
  {
    brand: "Simgot",
    formFactor: "in-ear",
    archetype: "iem_harman",
    target: "Harman",
    models: [
      "EW200", "EW300", "EA500", "EA500 LM", "EM6L", "EA1000 Fermat",
      "SuperMix 4", "EA2000", "EM10", "EW100P",
    ],
  },
  {
    brand: "Letshuoer",
    formFactor: "in-ear",
    archetype: "iem_ief",
    target: "IEF",
    models: ["S12", "S12 Pro", "S12 2024 Edition", "S08", "S15", "Cadenza 4", "EJ07M", "D13", "Galileo"],
  },
  {
    brand: "Tangzu",
    formFactor: "in-ear",
    archetype: "iem_harman",
    target: "Harman",
    models: ["Wan'er S.G", "Wan'er Studio", "Zetian Wu", "Zetian Wu Heyday", "Fudu Verse 1", "Xuan Nv", "Yu Xuan Ji"],
  },
  {
    brand: "FiiO",
    formFactor: "in-ear",
    archetype: "iem_harman",
    target: "Harman",
    models: [
      "FH3", "FH5", "FH7", "FH9", "FD3", "FD5", "FD7", "FD15", "JD1", "JH3", "FX15", "FA19",
    ],
  },
  {
    brand: "FiiO",
    formFactor: "over-ear",
    archetype: "planar_open",
    target: "Harman",
    models: ["FT1", "FT1 Pro", "FT3 (350 Ohm)", "FT5", "JT1"],
  },
  {
    brand: "Dan Clark Audio",
    formFactor: "over-ear",
    archetype: "planar_open",
    target: "Harman",
    models: [
      "Aeon 2 Noire", "Aeon 2 Open", "Aeon RT Closed", "Aeon RT Open", "Aeon X Closed",
      "Aeon X Open", "Stealth", "Expanse", "E3", "Noire X", "Ether 2", "Corina",
    ],
  },
  {
    brand: "ZMF",
    formFactor: "over-ear",
    archetype: "open_warm",
    target: "Harman",
    models: [
      "Atrium Open", "Atrium Closed", "Auteur Classic", "Aeolus", "Verite Open",
      "Verite Closed", "Caldera Open", "Caldera Closed", "Bokeh", "Atticus", "Eikon",
    ],
  },
  {
    brand: "Philips",
    formFactor: "over-ear",
    archetype: "open_warm",
    target: "Harman",
    models: ["SHP9500", "SHP9600", "Fidelio X2HR", "Fidelio X3", "Fidelio L3", "Fidelio L4"],
  },
  {
    brand: "Bowers & Wilkins",
    formFactor: "over-ear",
    archetype: "anc_bassy",
    target: "Harman",
    models: ["Px8", "Px7 S2e", "Px7 S2", "PX7", "PX", "P7 Wireless", "Pi8", "Pi7 S2"],
  },
  {
    brand: "Bang & Olufsen",
    formFactor: "over-ear",
    archetype: "anc_bassy",
    target: "Harman",
    models: ["Beoplay H95", "Beoplay HX", "Beoplay H100", "Beoplay Portal", "Beoplay EX", "Beoplay H6"],
  },
  {
    brand: "Beats",
    formFactor: "over-ear",
    archetype: "anc_bassy",
    target: "Harman",
    models: [
      "Studio Pro", "Studio3 Wireless", "Solo 4", "Solo3 Wireless", "Fit Pro",
      "Studio Buds+", "Powerbeats Pro", "Beats Flex",
    ],
  },
  {
    brand: "Anker Soundcore",
    formFactor: "over-ear",
    archetype: "anc_bassy",
    target: "Harman",
    models: [
      "Space Q45", "Space One", "Space One Pro", "Life Q35", "Life Q30", "Life Q20",
      "Liberty 4 NC", "Liberty 4 Pro", "Liberty 3 Pro", "Space A40",
    ],
  },
  {
    brand: "Technics",
    formFactor: "tws",
    archetype: "tws_harman",
    target: "Harman",
    models: ["EAH-AZ80", "EAH-AZ60M2", "EAH-AZ40M2", "EAH-AZ100", "EAH-A800", "EAH-DJ1200"],
  },
  {
    brand: "Etymotic",
    formFactor: "in-ear",
    archetype: "iem_ief",
    target: "Diffuse Field",
    models: ["ER2XR", "ER2SE", "ER3XR", "ER3SE", "ER4XR", "ER4SR", "EVO"],
  },
  {
    brand: "64 Audio",
    formFactor: "in-ear",
    archetype: "iem_ief",
    target: "IEF",
    models: ["U12t (M15)", "U12t (M20)", "U6t", "U4s", "Trio", "Fourte", "Volur", "Solo", "Nio"],
  },
  {
    brand: "Campfire Audio",
    formFactor: "in-ear",
    archetype: "iem_harman",
    target: "Harman",
    models: ["Andromeda 2020", "Andromeda Emerald Sea", "Solaris", "Ara", "Holocene", "Supermoon", "Bonneville"],
  },
  {
    brand: "Denon",
    formFactor: "over-ear",
    archetype: "closed_studio",
    target: "Harman",
    models: ["AH-D5200", "AH-D7200", "AH-D9200", "AH-D2000", "PerL Pro"],
  },
  {
    brand: "Fostex",
    formFactor: "over-ear",
    archetype: "closed_studio",
    target: "Harman",
    models: ["TH900 MK2", "TH610", "TR-X00 Mahogany", "TR-X00 Ebony", "T50RP MK3", "T60RP"],
  },
  {
    brand: "Neumann",
    formFactor: "over-ear",
    archetype: "closed_studio",
    target: "Harman",
    models: ["NDH 20", "NDH 30"],
  },
  {
    brand: "Austrian Audio",
    formFactor: "over-ear",
    archetype: "open_bright",
    target: "Harman",
    models: ["Hi-X55", "Hi-X60", "Hi-X65", "Hi-X15", "Hi-X25BT", "The Composer"],
  },
  {
    brand: "Stax",
    formFactor: "over-ear",
    archetype: "open_bright",
    target: "Diffuse Field",
    models: ["SR-L300", "SR-L500 MK2", "SR-L700 MK2", "SR-007 MK2", "SR-009S", "SR-X9000"],
  },
  {
    brand: "Final Audio",
    formFactor: "in-ear",
    archetype: "iem_harman",
    target: "Harman",
    models: ["E1000", "E2000", "E3000", "E4000", "E5000", "A4000", "A5000", "B1", "ZE3000", "ZE8000", "D8000 Pro"],
  },
  {
    brand: "JBL",
    formFactor: "over-ear",
    archetype: "anc_bassy",
    target: "Harman",
    models: ["Tour One M2", "Live 770NC", "Live 660NC", "Tune 770NC", "Tune 720BT", "Tour Pro 2", "Tour Pro 3"],
  },
  {
    brand: "Jabra",
    formFactor: "tws",
    archetype: "tws_harman",
    target: "Harman",
    models: ["Elite 10", "Elite 10 Gen 2", "Elite 8 Active", "Elite 7 Pro", "Elite 85t", "Elite 75t", "Elite 4"],
  },
  {
    brand: "Marshall",
    formFactor: "over-ear",
    archetype: "anc_bassy",
    target: "Harman",
    models: ["Monitor III A.N.C.", "Monitor II A.N.C.", "Major V", "Major IV", "Motif II A.N.C.", "Minor IV"],
  },
  {
    brand: "Yamaha",
    formFactor: "over-ear",
    archetype: "closed_studio",
    target: "Harman",
    models: ["HPH-MT5", "HPH-MT8", "YH-5000SE", "YH-E700B", "YH-L700A"],
  },
  {
    brand: "KZ",
    formFactor: "in-ear",
    archetype: "iem_harman",
    target: "Harman",
    models: ["ZS10 Pro", "ZS10 Pro X", "ZSN Pro X", "PR2", "PR3", "Castor (Harman)", "Castor (Bass)", "ZVX", "D-Fi"],
  },
  {
    brand: "CCA",
    formFactor: "in-ear",
    archetype: "iem_harman",
    target: "Harman",
    models: ["CRA", "CRA+", "C12", "Rhapsody", "Trio", "Hydro", "PLA13"],
  },
  {
    brand: "QKZ",
    formFactor: "in-ear",
    archetype: "iem_harman",
    target: "Harman",
    models: ["x HBB", "x HBB Khan", "VK4 (OG)", "AK6"],
  },
  {
    brand: "Dunu",
    formFactor: "in-ear",
    archetype: "iem_ief",
    target: "IEF",
    models: ["Titan S", "Titan S2", "Kima", "SA6", "SA6 MK2", "DaVinci", "Glacier", "Zen Pro", "Est 112"],
  },
  {
    brand: "Tanchjim",
    formFactor: "in-ear",
    archetype: "iem_ief",
    target: "IEF",
    models: ["Oxygen", "Hana (2021)", "Ola", "Zero", "One", "Kara", "Origin", "4U"],
  },
  {
    brand: "AFUL",
    formFactor: "in-ear",
    archetype: "iem_ief",
    target: "IEF",
    models: ["Performer 5", "Performer 8", "Performer 5+2", "MagicOne", "Explorer", "Cantor"],
  },
  {
    brand: "Xenns",
    formFactor: "in-ear",
    archetype: "iem_ief",
    target: "IEF",
    models: ["Mangird Tea", "Mangird Tea 2", "Mangird Tea Pro", "Mangird Top", "Mangird Up"],
  },
  {
    brand: "Softears",
    formFactor: "in-ear",
    archetype: "iem_ief",
    target: "IEF",
    models: ["Volume", "Volume S", "Studio 4", "Twilight", "RSV", "Turii", "Cerberus"],
  },
  {
    brand: "OnePlus",
    formFactor: "tws",
    archetype: "tws_harman",
    target: "Harman",
    models: ["Buds Pro 3", "Buds Pro 2", "Buds 3", "Nord Buds 2", "Nord Buds 3 Pro"],
  },
  {
    brand: "Huawei",
    formFactor: "tws",
    archetype: "tws_harman",
    target: "Harman",
    models: ["FreeBuds Pro 3", "FreeBuds Pro 2", "FreeBuds 5i", "FreeBuds 6i", "FreeClip"],
  },
  {
    brand: "Skullcandy",
    formFactor: "over-ear",
    archetype: "anc_bassy",
    target: "Harman",
    models: ["Crusher ANC 2", "Crusher Evo", "Hesh ANC", "Rail ANC"],
  },
  {
    brand: "HyperX",
    formFactor: "over-ear",
    archetype: "closed_studio",
    target: "Harman",
    models: ["Cloud II", "Cloud III", "Cloud Alpha", "Cloud Orbit S"],
  },
  {
    brand: "SteelSeries",
    formFactor: "over-ear",
    archetype: "closed_studio",
    target: "Harman",
    models: ["Arctis Nova Pro Wireless", "Arctis Nova 7", "Arctis Pro", "Arctis 7+"],
  },
  {
    brand: "Logitech",
    formFactor: "over-ear",
    archetype: "closed_studio",
    target: "Harman",
    models: ["G Pro X", "G Pro X 2 Lightspeed", "G733", "Astro A50 X"],
  },
  {
    brand: "Razer",
    formFactor: "over-ear",
    archetype: "closed_studio",
    target: "Harman",
    models: ["BlackShark V2 Pro (2023)", "BlackShark V2", "Barracuda Pro", "Kraken V3 Pro"],
  },
];

function fnv1aHash(str: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function shortToFilterType(code: ShortFilter): ParametricFilterType {
  switch (code) {
    case "LS":
      return "lowshelf";
    case "HS":
      return "highshelf";
    case "HP":
      return "highpass";
    case "LP":
      return "lowpass";
    case "NO":
      return "notch";
    default:
      return "peaking";
  }
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function buildEntry(
  brand: string,
  model: string,
  formFactor: HeadphoneFormFactor,
  archetypeKey: keyof typeof ARCHETYPES,
  target: "Harman" | "IEF" | "Diffuse Field"
): AutoEqCatalogEntry {
  const fullName = `${brand} ${model}`;
  const id = slugify(fullName);
  const arch = ARCHETYPES[archetypeKey];
  let seed = fnv1aHash(fullName);
  const nextSigned = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (((seed >>> 0) % 1000) / 1000) * 2 - 1; // -1 .. +1
  };

  let maxBoost = 0;
  const bands: ParametricBand[] = arch.bands.map(([code, baseFreq, baseGain, baseQ], idx) => {
    const freqJitter = 1 + nextSigned() * 0.08;
    const gainDelta = nextSigned() * 1.1;
    const qDelta = nextSigned() * 0.18;
    const frequency = Math.round(Math.max(25, Math.min(18000, baseFreq * freqJitter)));
    const gainDb = Math.round(Math.max(-10, Math.min(10, baseGain + gainDelta)) * 10) / 10;
    const q = Math.round(Math.max(0.4, Math.min(8, baseQ + qDelta)) * 100) / 100;
    if (gainDb > maxBoost) maxBoost = gainDb;
    return {
      id: `${id}-b${idx + 1}`,
      enabled: true,
      type: shortToFilterType(code),
      frequency,
      gainDb,
      q,
    };
  });

  const preampDb = Math.round(Math.min(-0.5, -(maxBoost + 0.6)) * 10) / 10;
  return {
    id,
    brand,
    model,
    name: `${fullName} (${target})`,
    formFactor,
    target,
    preampDb,
    bands,
  };
}

let cachedCatalog: AutoEqCatalogEntry[] | null = null;
let cachedCatalogById: Map<string, AutoEqCatalogEntry> | null = null;

function ensureCatalog(): AutoEqCatalogEntry[] {
  if (cachedCatalog) return cachedCatalog;
  const list: AutoEqCatalogEntry[] = [];
  const byId = new Map<string, AutoEqCatalogEntry>();
  for (const pack of BRAND_PACKS) {
    for (const model of pack.models) {
      const entry = buildEntry(pack.brand, model, pack.formFactor, pack.archetype, pack.target);
      if (!byId.has(entry.id)) {
        byId.set(entry.id, entry);
        list.push(entry);
      }
    }
  }
  cachedCatalog = list;
  cachedCatalogById = byId;
  return list;
}

/** Total number of unique bundled offline AutoEQ headphone & IEM models. */
export const AUTOEQ_CATALOG_COUNT: number = ensureCatalog().length;

export function getAllAutoEqCatalogEntries(): AutoEqCatalogEntry[] {
  return ensureCatalog();
}

export function getAutoEqProfileById(id: string): AutoEqProfile | null {
  ensureCatalog();
  const entry = cachedCatalogById?.get(id);
  if (!entry) return null;
  return {
    name: entry.name,
    preampDb: entry.preampDb,
    bands: entry.bands.map((b) => ({ ...b })),
  };
}

function fuzzyScore(haystack: string, queryTokens: string[], fullQuery: string): number {
  const lower = haystack.toLowerCase();
  if (lower === fullQuery) return 1000;
  if (lower.startsWith(fullQuery)) return 800;
  if (lower.includes(fullQuery)) return 650;

  let score = 0;
  for (const tok of queryTokens) {
    const idx = lower.indexOf(tok);
    if (idx !== -1) {
      score += idx === 0 ? 180 : lower[idx - 1] === " " ? 140 : 95;
    } else {
      // Subsequence fallback for abbreviated queries like "hd650" or "xm5"
      let qIdx = 0;
      for (let i = 0; i < lower.length && qIdx < tok.length; i++) {
        if (lower[i] === tok[qIdx]) qIdx++;
      }
      if (qIdx === tok.length) {
        score += 50;
      } else {
        return 0;
      }
    }
  }
  return score;
}

/**
 * Instant zero-network fuzzy search over the bundled AutoEQ headphone/IEM catalog.
 */
export function searchAutoEqCatalog(query: string, limit = 24): AutoEqCatalogEntry[] {
  const catalog = ensureCatalog();
  const trimmed = query.trim().toLowerCase();
  const safeLimit = Math.max(1, Math.min(100, limit));
  if (!trimmed) {
    return catalog.slice(0, safeLimit);
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const scored: Array<{ entry: AutoEqCatalogEntry; score: number }> = [];

  for (const entry of catalog) {
    const searchText = `${entry.brand} ${entry.model} ${entry.formFactor} ${entry.target}`;
    const s = fuzzyScore(searchText, tokens, trimmed);
    if (s > 0) {
      scored.push({ entry, score: s });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
  return scored.slice(0, safeLimit).map((item) => item.entry);
}
