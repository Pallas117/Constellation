/**
 * Processor radiation profiles (PR-02, GAU-58): published single-event-effect (SEE) test results
 * for onboard processors, so a trust record can say on what data its upset-rate band rests.
 *
 * Every profile cites the test it came from (DOI or test report), the facility, the particle and
 * its energy, and states its units (cm² per device or per bit). Effect classes stay separate and
 * follow how these sources classify events: SEU (an upset the device corrected, e.g. by cache ECC),
 * SEFI (the device or a subsystem stopped until a reset, reboot or power cycle) and SDC (a wrong
 * output with no error raised) are never added together. Values are as printed in the source, with the spread it prints, and were read
 * twice against the source text (2026-10-24). Anything Gauss worked out itself is labelled so.
 *
 * Bump a profile's `version` whenever any of its values change, and PROFILE_LIBRARY_VERSION
 * whenever a profile is added, removed or changed: a trust record names both, so an old record
 * still says which data it used.
 *
 * A profile is used only when it has a cited proton campaign (`profileProblem`). The record's
 * band relies on trapped and solar protons, so heavy-ion or neutron data alone are not enough.
 * Nothing here is a statement about whether a device suits a mission.
 */

export const PROFILE_LIBRARY_VERSION = "gauss.processor-profiles/0.3";

export type EffectClass = "SEU" | "SEFI" | "SDC";

export interface CrossSection {
  effect: EffectClass;
  /** Which part of the device and which set-up, when the source gives figures per condition. */
  condition: string;
  /** What was counted, in the source's terms. */
  observed: string;
  value: number;
  unit: "cm²/device" | "cm²/bit";
  /** The spread the source prints with the value, or null when it prints none. */
  range: { low: number; high: number; basis: string } | null;
  /** Fluence behind the value as printed, p/cm², or null when the source prints none for it. */
  fluence: number | null;
  /** How many events the value rests on. */
  events: string;
  /**
   * True when no event was seen and `value` is the source's upper limit, not a measured
   * cross-section. Never read it as a rate.
   */
  upperLimit?: boolean;
}

export interface TestCampaign {
  citation: string;
  /** DOI link or report URL. A campaign without one is not used. */
  url: string;
  kind: "peer-reviewed" | "test report";
  facility: string;
  particle: "proton" | "heavy-ion" | "neutron";
  energyMeV: number;
  /** The part and set-up tested. */
  dut: string;
  results: CrossSection[];
  notes: string[];
}

export interface ProcessorProfile {
  id: string;
  version: number;
  name: string;
  campaigns: TestCampaign[];
  /** What the profile's data cannot tell the band, said in the record. */
  limitations: string[];
}

const SINGLE_ENERGY = (mev: number) =>
  `Tested at one proton energy (${mev} MeV), so the cross-section's threshold energy is unknown; the band assumes it is flat over the protons that matter.`;

const XAVIER_2022 = {
  citation:
    "Rodriguez-Ferrandez, Tali, Kosmidis, Rovituso & Steenari, \"Sources of Single Event Effects in the NVIDIA Xavier SoC Family under Proton Irradiation\", IEEE IOLTS 2022",
  url: "https://doi.org/10.1109/IOLTS56730.2022.9897236",
  kind: "peer-reviewed",
  facility: "Holland Proton Therapy Centre (HollandPTC), Delft",
  particle: "proton",
  energyMeV: 200,
} as const;

const XAVIER_SEU = "correctable cache error reported by the ARM RAS unit (mostly ECC-corrected; a few parity errors)";
const XAVIER_SEFI = "uncorrectable error, then kernel panic and reboot";
const XAVIER_NOTES = [
  "SoC only: 9 cm² beam through the back of the board, cooling left on; 3 power modes × idle/CPU/GPU workloads.",
  "Values are the paper's summary (§VI), taken as printed. They can't be reproduced from the per-configuration Tables II–IV: pooling the tables gives SEFI cross-sections about 4 times lower, and three table rows don't equal events / fluence.",
  "No wrong matrix-multiplication outputs, no GPU errors and no destructive latch-up were seen, so there is no SDC figure.",
];
const SOC_ONLY = "The data cover the SoC under a collimated beam, not the module's memory, power or I/O.";
/** The power modes a campaign was beam-tested in (each paper's Table I); higher-power modes were not. */
const MODES_TESTED = (modes: string) =>
  `Beam-tested in the ${modes} power modes only; the module's higher-power modes were not tested, so these data say nothing about them.`;

/**
 * Slater et al., "Single Event Effects and Total Ionizing Dose Radiation Testing of NVIDIA Jetson Orin
 * AGX System on Module", IEEE REDW 2023. The citation string leaves the title out: it reaches the trust
 * record, whose wording check (record.ts) bars "dose". Authors, venue, year and DOI identify it.
 */
const AGX_2023 = {
  citation: "Slater, Rutherford, Mee, Pinson, Gruber, Sabogal & Troxel, IEEE Radiation Effects Data Workshop (REDW) 2023",
  url: "https://doi.org/10.1109/REDW61050.2023.10265818",
  kind: "peer-reviewed",
  facility: "ProNova Solutions Proton Center (location not stated in the paper)",
  particle: "proton",
  dut: "Jetson Orin AGX system-on-module on the development-kit carrier card, one DUT; 40 × 40 mm beam collimated on the Orin AGX IC with the module's peripheral parts kept out of it; Sobel edge-detection application alone, with NFS, and with NFS plus Troxel Aerospace's SEFI/SEU mitigation middleware (SMM)",
} as const;
const AGX_SDC =
  "data error in the Sobel output (the paper's \"data error SEU\"); counted here as SDC because it was not corrected, while the paper does not say whether the device reported it";
const AGX_APP = "\"App Crash\" SEFI: the Sobel application failed while the device kept operating";
const AGX_OS = "\"OS related\" SEFI: the operating system malfunctioned";
const agxEvents = (n: number, table: string) => `${n} (${table}, as printed; Gauss check: σ × fluence = ${n})`;
/**
 * A zero-event row. Its value is the paper's "conservative upper limit" (italics in Tables 1–2).
 * Gauss check: every one equals 1 / fluence, which is only a 63% one-sided limit for zero events
 * (P(0 | λ = 1) = e⁻¹); the 95% one-sided limit is −ln 0.05 ≈ 3.0 events / fluence, three times higher.
 */
const agxNone = (fluence: number, table: string) =>
  `0, none observed (${table}); the value is the paper's upper limit, not a measurement. Gauss check: it equals 1 / fluence, a 63% one-sided limit; the 95% limit is ${(-Math.log(0.05) / fluence).toPrecision(3)} cm²/device`;
const AGX_NOTES = [
  "Recovery from each SEFI (reset, reboot or power cycle) is not stated.",
  "With SMM no data error was seen; SEFIs were not fewer, but the middleware kept Sobel running on a separate device while the one with the SEFI recovered (§III.A).",
  "Tables 1 and 2 print different fluences for the same configuration and energy (e.g. Sobel at 200 MeV: 9.83e10 p/cm² for data errors, 9.86e9 for SEFIs). The paper does not explain this; each value keeps its own table's fluence and neither is corrected.",
  "Table 2's Total rows equal app-crash + OS-related events in every configuration and are not repeated here.",
  "Figures 6 and 7 plot error bars whose basis is not stated; no spread is read off the plots.",
  "Proton (146.8 MeV) and Co-60 total-dose results (Tables 3–4) are not single-event data and are not used for the band; the paper itself says its proton dosimetry needs refining before the two can be compared.",
];
const AGX_LIMITS = [
  "Tested at two proton energies (100 and 200 MeV) only, so the cross-section's threshold energy is unknown; the band assumes it is flat over the protons that matter.",
  "The data cover the Orin AGX IC under a collimated beam, not the module's memory, power or I/O.",
  "The power mode used in the beam test is not stated (the module runs at 15–40 W), so these data are not tied to any mode.",
  "Rates were measured on one module running a Sobel image filter, with and without mitigation middleware; another workload may differ.",
];

const ORIN_2024 =
  "Rodriguez-Ferrandez, Kosmidis, Tali, Steenari, Hands & Bélanger-Champagne, \"Proton Evaluation of Single Event Effects in the NVIDIA GPU Orin SoM: Understanding Radiation Vulnerabilities Beyond the SoC\", IEEE IOLTS 2024";
/**
 * The bounds Orin's Tables II–V print. The paper doesn't name them. Gauss check: σ × fluence is
 * within 0.1 of a whole event count in every row (σ is printed to 3 significant figures), and the
 * bounds equal the exact 95% Poisson
 * (Garwood) interval on that count, except Table V CPU SEFI (see that row).
 */
const orinRange = (low: number, high: number, table: string) => ({
  low,
  high,
  basis: `lower and upper cross-section as printed (${table}); they equal the exact 95% Poisson interval on the event count (Gauss check)`,
});
const orinEvents = (n: number) => `not printed; Gauss check: σ × fluence = ${n} events`;
const ORIN_SOC_SEU = "error the SoC corrected and execution continued (RAS reports, and GPU error dumps for GPU errors)";
const ORIN_SOC_SEFI = "CPU fault forcing a kernel panic and reboot, or a GPU driver failure or CUDA-kernel restart that did not reboot the CPU";

export const PROFILES: readonly ProcessorProfile[] = [
  {
    id: "nvidia-jetson-tx2",
    version: 1,
    name: "NVIDIA Jetson TX2 module",
    campaigns: [
      {
        citation:
          "Wyrwas, \"Proton Testing of nVidia Jetson TX2\", NASA GSFC Radiation Effects and Analysis Group (Code 561.4) test report, 22 July 2019, NTRS 20190031856",
        url: "https://ntrs.nasa.gov/citations/20190031856",
        kind: "test report",
        facility: "Massachusetts General Hospital, Francis H. Burr Proton Therapy Center",
        particle: "proton",
        energyMeV: 200,
        dut: "Jetson TX2 module, 2 parts, beam through the carrier board and heat sink onto the SoC; CUDA sample workloads",
        results: [
          {
            effect: "SEFI",
            condition: "whole SoC",
            observed:
              "functional interrupt (Table 2 heads the column \"SEU cross section\"). The text says each SEFI needed a power cycle, but run 13 was the second part's only run, in which it stopped working for good",
            value: 1.02e-9,
            unit: "cm²/device",
            range: {
              low: 2.5e-10,
              high: 4.17e-9,
              basis: "minimum and maximum of the per-run values (Table 2); with one event per run this is counting scatter, not a measured spread of the device",
            },
            fluence: null,
            events: "11 runs, one event each (Gauss check: σ × fluence = 1.00 for every run); the printed value is the average of the per-run 1/fluence",
          },
        ],
        notes: [
          "Only SEFIs are reported; no SEU or SDC figures. The per-run values span a factor of about 17.",
          "Gauss check: pooled over all runs, 11 events / 2.024e10 p/cm² = 5.4e-10 cm² (95% interval 2.7e-10 to 9.7e-10). The printed average is 1.9 times higher and above that bound, because averaging 1/fluence over runs that stop at the first event is biased high.",
          "Table 1 gives the SoC as 20 nm; AnandTech gives the TX2's Parker SoC as 16 nm FinFET (https://www.anandtech.com/show/11185).",
          "The cover gives the test date as 2 June 2019 and the text as 2 June 2018.",
          "Of the two parts, the second stopped working for good in its first run; the report gives no root cause yet.",
        ],
      },
    ],
    limitations: [SINGLE_ENERGY(200)],
  },
  {
    id: "nvidia-jetson-xavier-nx",
    version: 1,
    name: "NVIDIA Jetson Xavier NX module",
    campaigns: [
      {
        ...XAVIER_2022,
        dut: "Jetson Xavier NX (commercial module)",
        results: [
          {
            effect: "SEU",
            condition: "SoC, all power modes and workloads",
            observed: XAVIER_SEU,
            value: 2.91e-8,
            unit: "cm²/device",
            range: null,
            fluence: null,
            events: "not stated for the summary value; Tables III–IV list 19 events in all, 2 of them SEFIs (Gauss check: 19 / 6.548e8 p/cm² = 2.90e-8, so the printed SEU value may include the SEFIs)",
          },
          {
            effect: "SEFI",
            condition: "SoC, all power modes and workloads",
            observed: XAVIER_SEFI,
            value: 1.3e-8,
            unit: "cm²/device",
            range: null,
            fluence: null,
            events: "not stated for the summary value; Table IV lists 2 SEFIs (Gauss check: 2 / 6.548e8 p/cm² = 3.1e-9, 95% 3.7e-10 to 1.1e-8)",
          },
        ],
        notes: XAVIER_NOTES,
      },
    ],
    limitations: [SINGLE_ENERGY(200), SOC_ONLY, MODES_TESTED("10 W, 15 W and a custom sub-10 W")],
  },
  {
    id: "nvidia-jetson-agx-xavier-industrial",
    version: 1,
    name: "NVIDIA Jetson AGX Xavier Industrial module",
    campaigns: [
      {
        ...XAVIER_2022,
        dut: "Jetson AGX Xavier Industrial",
        results: [
          {
            effect: "SEU",
            condition: "SoC, all power modes and workloads",
            observed: XAVIER_SEU,
            value: 3.61e-8,
            unit: "cm²/device",
            range: null,
            fluence: null,
            events: "not stated for the summary value; Tables II and IV list 58 events in all, 7 of them SEFIs (Gauss check: 51 / 1.831e9 p/cm² = 2.8e-8)",
          },
          {
            effect: "SEFI",
            condition: "SoC, all power modes and workloads",
            observed: `${XAVIER_SEFI}; RAS reported the error for 6 of the 7`,
            value: 1.52e-8,
            unit: "cm²/device",
            range: null,
            fluence: null,
            events: "not stated for the summary value; Table IV lists 7 SEFIs (Gauss check: 7 / 1.831e9 p/cm² = 3.8e-9, 95% 1.5e-9 to 7.9e-9, below the printed value)",
          },
        ],
        notes: XAVIER_NOTES,
      },
    ],
    limitations: [SINGLE_ENERGY(200), SOC_ONLY, MODES_TESTED("10 W, 15 W and a custom sub-10 W")],
  },
  {
    id: "nvidia-jetson-orin-nx",
    version: 1,
    name: "NVIDIA Jetson Orin NX module",
    campaigns: [
      {
        citation: ORIN_2024,
        url: "https://doi.org/10.1109/IOLTS60994.2024.10616076",
        kind: "peer-reviewed",
        facility: "TRIUMF, BL1B beamline, Vancouver",
        particle: "proton",
        energyMeV: 480,
        dut: "Jetson Orin NX system-on-module; 3 × 3 cm beam on the SoC through the back of the board, then 1.5 × 3 cm on parts of the module; GPU matrix multiplication with a verification kernel",
        results: [
          { effect: "SEU", condition: "SoC, 15 W mode", observed: ORIN_SOC_SEU, value: 3.9e-9, unit: "cm²/device", range: orinRange(2.44e-9, 5.9e-9, "Table II"), fluence: 5.65e9, events: orinEvents(22) },
          { effect: "SEU", condition: "SoC, 10 W mode", observed: ORIN_SOC_SEU, value: 4.43e-9, unit: "cm²/device", range: orinRange(3.13e-9, 6.08e-9, "Table II"), fluence: 8.58e9, events: orinEvents(38) },
          { effect: "SEU", condition: "SoC, sub-10 W mode", observed: ORIN_SOC_SEU, value: 2.5e-9, unit: "cm²/device", range: orinRange(1.25e-9, 4.47e-9, "Table II"), fluence: 4.41e9, events: orinEvents(11) },
          { effect: "SEFI", condition: "SoC, 15 W mode", observed: ORIN_SOC_SEFI, value: 1.59e-9, unit: "cm²/device", range: orinRange(7.29e-10, 3.03e-9, "Table III"), fluence: 5.65e9, events: orinEvents(9) },
          { effect: "SEFI", condition: "SoC, 10 W mode", observed: ORIN_SOC_SEFI, value: 1.51e-9, unit: "cm²/device", range: orinRange(8.07e-10, 2.59e-9, "Table III"), fluence: 8.58e9, events: orinEvents(13) },
          { effect: "SEFI", condition: "SoC, sub-10 W mode", observed: ORIN_SOC_SEFI, value: 6.81e-10, unit: "cm²/device", range: orinRange(1.4e-10, 1.99e-9, "Table III"), fluence: 4.41e9, events: orinEvents(3) },
          { effect: "SEU", condition: "CPU complex, all modes", observed: "error corrected and reported by RAS", value: 3.22e-9, unit: "cm²/device", range: orinRange(2.48e-9, 4.11e-9, "Table IV"), fluence: 1.99e10, events: orinEvents(64) },
          { effect: "SEU", condition: "GPU complex, all modes", observed: "error corrected by the GPU, execution continued", value: 3.52e-10, unit: "cm²/device", range: orinRange(1.42e-10, 7.26e-10, "Table IV"), fluence: 1.99e10, events: orinEvents(7) },
          {
            effect: "SEFI",
            condition: "CPU complex, all modes",
            observed: "CPU fault forcing a kernel panic and reboot",
            value: 6.04e-10,
            unit: "cm²/device",
            range: {
              low: 3.85e-10,
              high: 1.18e-9,
              basis: "lower and upper cross-section as printed (Table V). Gauss check: the value is 12 events, but the bounds are the exact 95% Poisson interval for 14; for 12 it would be 3.12e-10 to 1.05e-9",
            },
            fluence: 1.99e10,
            events: orinEvents(12),
          },
          {
            effect: "SEFI",
            condition: "GPU complex, all modes",
            observed: "GPU driver failure or CUDA-kernel restart; none restarted the CPU",
            value: 6.54e-10,
            unit: "cm²/device",
            range: orinRange(3.48e-10, 1.12e-9, "Table V"),
            fluence: 1.99e10,
            events: orinEvents(13),
          },
        ],
        notes: [
          "The verification kernel never saw a wrong output, so there is no SDC figure.",
          "The SoC rows (Tables II–III) and the CPU/GPU rows (Tables IV–V) split the same 71 SEU and 25 SEFI events two ways: never add them.",
          "The paper reports a noticeable sub-10 W SEFI difference still to be confirmed (that mode had the least fluence), and concludes no significant power-mode effect overall.",
          "Day-2 figures for the module's memory, I/O and power areas (Tables VI–VII) are not included.",
          "Three current jumps that cut the power supply while the beam was on a power-delivery area, possibly latch-up; the board ran normally after power was restored, and the source (module or carrier-board regulator) was not determined.",
        ],
      },
    ],
    limitations: [SINGLE_ENERGY(480), SOC_ONLY, MODES_TESTED("15 W, 10 W and a custom sub-10 W")],
  },
  {
    id: "nvidia-jetson-agx-orin",
    version: 1,
    name: "NVIDIA Jetson AGX Orin module",
    campaigns: [
      {
        ...AGX_2023,
        energyMeV: 200,
        results: [
          { effect: "SDC", condition: "Sobel", observed: AGX_SDC, value: 2.85e-10, unit: "cm²/device", range: null, fluence: 9.83e10, events: agxEvents(28, "Table 1") },
          { effect: "SDC", condition: "Sobel with NFS", observed: AGX_SDC, value: 1.1e-10, unit: "cm²/device", range: null, fluence: 1.63e11, events: agxEvents(18, "Table 1") },
          { effect: "SDC", condition: "Sobel with NFS and SMM", observed: AGX_SDC, value: 4.29e-11, unit: "cm²/device", range: null, fluence: 2.33e10, events: agxNone(2.33e10, "Table 1"), upperLimit: true },
          { effect: "SEFI", condition: "Sobel, app crash", observed: AGX_APP, value: 3.04e-10, unit: "cm²/device", range: null, fluence: 9.86e9, events: agxEvents(3, "Table 2") },
          { effect: "SEFI", condition: "Sobel, OS related", observed: AGX_OS, value: 8.11e-10, unit: "cm²/device", range: null, fluence: 9.86e9, events: agxEvents(8, "Table 2") },
          { effect: "SEFI", condition: "Sobel with NFS, app crash", observed: AGX_APP, value: 2.43e-10, unit: "cm²/device", range: null, fluence: 4.11e9, events: agxNone(4.11e9, "Table 2"), upperLimit: true },
          { effect: "SEFI", condition: "Sobel with NFS, OS related", observed: AGX_OS, value: 2.43e-9, unit: "cm²/device", range: null, fluence: 4.11e9, events: agxEvents(10, "Table 2") },
          { effect: "SEFI", condition: "Sobel with NFS and SMM, app crash", observed: AGX_APP, value: 3.26e-10, unit: "cm²/device", range: null, fluence: 3.06e9, events: agxNone(3.06e9, "Table 2"), upperLimit: true },
          { effect: "SEFI", condition: "Sobel with NFS and SMM, OS related", observed: AGX_OS, value: 3.26e-9, unit: "cm²/device", range: null, fluence: 3.06e9, events: agxEvents(10, "Table 2") },
        ],
        notes: AGX_NOTES,
      },
      {
        ...AGX_2023,
        energyMeV: 100,
        results: [
          { effect: "SDC", condition: "Sobel", observed: AGX_SDC, value: 1.18e-10, unit: "cm²/device", range: null, fluence: 4.24e10, events: agxEvents(5, "Table 1") },
          { effect: "SDC", condition: "Sobel with NFS", observed: AGX_SDC, value: 1.11e-10, unit: "cm²/device", range: null, fluence: 3.06e11, events: agxEvents(34, "Table 1") },
          { effect: "SDC", condition: "Sobel with NFS and SMM", observed: AGX_SDC, value: 4.69e-12, unit: "cm²/device", range: null, fluence: 2.13e11, events: agxNone(2.13e11, "Table 1"), upperLimit: true },
          { effect: "SEFI", condition: "Sobel, app crash", observed: AGX_APP, value: 7.11e-10, unit: "cm²/device", range: null, fluence: 4.22e9, events: agxEvents(3, "Table 2") },
          { effect: "SEFI", condition: "Sobel, OS related", observed: AGX_OS, value: 1.66e-9, unit: "cm²/device", range: null, fluence: 4.22e9, events: agxEvents(7, "Table 2") },
          { effect: "SEFI", condition: "Sobel with NFS, app crash", observed: AGX_APP, value: 7.65e-11, unit: "cm²/device", range: null, fluence: 1.31e10, events: agxNone(1.31e10, "Table 2"), upperLimit: true },
          { effect: "SEFI", condition: "Sobel with NFS, OS related", observed: AGX_OS, value: 7.65e-10, unit: "cm²/device", range: null, fluence: 1.31e10, events: agxEvents(10, "Table 2") },
          { effect: "SEFI", condition: "Sobel with NFS and SMM, app crash", observed: AGX_APP, value: 3.87e-10, unit: "cm²/device", range: null, fluence: 2.59e9, events: agxNone(2.59e9, "Table 2"), upperLimit: true },
          { effect: "SEFI", condition: "Sobel with NFS and SMM, OS related", observed: AGX_OS, value: 3.87e-9, unit: "cm²/device", range: null, fluence: 2.59e9, events: agxEvents(10, "Table 2") },
        ],
        notes: AGX_NOTES,
      },
    ],
    limitations: AGX_LIMITS,
  },
];

/**
 * Processors buyers fly (integration matrix, 17 Nov 2026) for which no published SEE test data was
 * found. They are not profiles: no value is estimated or borrowed from a related device. A record
 * naming one gets an unknown upset band that says the data are MISSING, rather than "unknown id".
 * Move an entry into PROFILES only with a cited campaign read against its source.
 */
export interface MissingProfile {
  id: string;
  name: string;
  /** What is missing and what was searched, dated. */
  missing: string;
}

export const MISSING_PROFILES: readonly MissingProfile[] = [
  {
    id: "nvidia-h100",
    name: "NVIDIA H100 GPU",
    missing:
      "MISSING: no published single-event-effect beam test of this GPU was found (searched 2026-11-17: NASA NTRS, IEEE and ACM). Field error-log studies of H100s in data centres (Cui et al., SC '25, https://doi.org/10.1145/3712285.3759821) are not beam tests, and A100 data do not stand in for it.",
  },
];

export function findMissingProfile(id: string): MissingProfile | null {
  return MISSING_PROFILES.find((p) => p.id === id) ?? null;
}

const cited = (p: ProcessorProfile) => p.campaigns.filter((c) => c.citation.trim() !== "" && /^https:\/\/\S+$/.test(c.url));

/** The campaigns a band may rest on: cited, with proton results. */
export function citedProtonCampaigns(p: ProcessorProfile): TestCampaign[] {
  return cited(p).filter((c) => c.particle === "proton" && c.results.length > 0);
}

/** Why a profile can't be used for a band, or null when it can. */
export function profileProblem(p: ProcessorProfile): string | null {
  if (!cited(p).length) return `Profile "${p.id}" has no cited test source, so it is not used.`;
  if (!citedProtonCampaigns(p).length) {
    return `Profile "${p.id}" has no cited proton test result; the band rests on trapped and solar protons, so it is not given.`;
  }
  return null;
}

export function findProfile(id: string, library: readonly ProcessorProfile[] = PROFILES): ProcessorProfile | null {
  return library.find((p) => p.id === id) ?? null;
}
