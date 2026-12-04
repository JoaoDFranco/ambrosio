// SPDX-License-Identifier: Apache-2.0
// Question leakage filter: 13-word shingles, 128 MinHash permutations and a 0.80 Jaccard threshold.
// Pure: no clock, no randomness; the permutation table is a fixed constant.

import { normaliseWhitespace } from '@ambrosio/kernel';

/** Words per shingle. */
export const LEAKAGE_SHINGLE_WORDS = 13;
/** Number of MinHash permutations. */
export const MINHASH_PERMUTATIONS = 128;
/** A question whose estimated Jaccard similarity to a corpus text reaches this is leaked. */
export const LEAKAGE_THRESHOLD = 0.8;
/** The prime modulus of every permutation, the first prime above 2^32. */
export const MINHASH_MODULUS = 4294967311;

/**
 * Fixed permutation coefficients `[a, b]` with `1 <= a < p` and `0 <= b < p`, produced once by a
 * splitmix32 sequence from the seed 0x9e3779b9 and frozen here so signatures are identical on
 * every machine and in every run.
 */
export const MINHASH_COEFFICIENTS: readonly (readonly [number, number])[] = [
  [1020716020, 454327756],
  [1275600320, 1215922603],
  [3678440606, 2025593743],
  [3627053798, 1707859284],
  [525044976, 2440575920],
  [36795292, 715746768],
  [3022766257, 82381813],
  [3803009467, 2046231700],
  [17524865, 2756851765],
  [3471521464, 3644456808],
  [2978767938, 3713039170],
  [1572180582, 860263572],
  [2791152507, 1474083179],
  [457728388, 3826376129],
  [1043132994, 2653856335],
  [3086738406, 2756875066],
  [510731059, 1390358041],
  [862704406, 1456707282],
  [4166492978, 1340702119],
  [2610375239, 2638089610],
  [2800543239, 3318192396],
  [400066240, 1657699361],
  [2189310020, 3117892220],
  [394862242, 3505447290],
  [1362732866, 2748526338],
  [3675431261, 330542031],
  [1930190630, 498537504],
  [4181940873, 1374579448],
  [2938021504, 1910098834],
  [1043078223, 493298383],
  [4191573748, 790020478],
  [4163250579, 2383210975],
  [2926703681, 1468973217],
  [4288010031, 162693761],
  [2944292534, 1398409540],
  [3085097172, 4125602577],
  [2538283157, 3341851074],
  [3009533537, 387744818],
  [1919142612, 3328254318],
  [2980113355, 1799924277],
  [1859625291, 3791582367],
  [2258748645, 4179146231],
  [2324856466, 3414429444],
  [3990866149, 3332734698],
  [1392196881, 2776390039],
  [722867133, 2322409325],
  [34075986, 3886409808],
  [332310066, 512492414],
  [4075545507, 4000193223],
  [1162964582, 4064223172],
  [1089754604, 3698489627],
  [4228773230, 3088075192],
  [1760864277, 2000688973],
  [2413169794, 1507316544],
  [4061072789, 2995327926],
  [1532211859, 2247538217],
  [4108832903, 2370790989],
  [1575665953, 3777880123],
  [403585734, 1404351815],
  [2502127007, 3594564504],
  [303717864, 13922398],
  [4088245736, 961239251],
  [138857832, 641712348],
  [2000738193, 3935755246],
  [3376895114, 3583346142],
  [832744174, 669872535],
  [1596423090, 2582318021],
  [4280987229, 3663345164],
  [178738786, 1687990707],
  [1593683308, 3712968916],
  [2259102888, 1107423369],
  [3234810969, 1091691218],
  [1701689167, 550052781],
  [186641125, 301742255],
  [1975705238, 1179721448],
  [273787756, 1361318701],
  [2730292253, 2013930954],
  [2809837808, 1969806578],
  [182899036, 3396903753],
  [3024869187, 1971511064],
  [1410441252, 1512369244],
  [461810874, 3808713973],
  [3288131903, 1759570389],
  [2973017614, 1195296182],
  [3352572176, 1235020274],
  [3840966143, 2025849612],
  [3624814679, 1737523669],
  [692852915, 4100607400],
  [2370567638, 1021413235],
  [373707185, 1357688633],
  [2136266592, 3908728009],
  [1442150246, 3249788025],
  [3616464828, 3470886372],
  [2368932036, 3697179424],
  [1871427373, 1000729852],
  [2855801012, 2413834214],
  [1508534423, 2007239091],
  [3830844325, 438095759],
  [288917184, 3322894177],
  [2444865673, 2503642926],
  [2805083418, 3983222426],
  [2179509207, 1223501830],
  [4248620444, 3149155103],
  [745860226, 1580893437],
  [2976877828, 3686051191],
  [3097700668, 840076612],
  [2122959804, 3916747622],
  [3946858284, 59338608],
  [1880705936, 489085386],
  [632122036, 4268045241],
  [3631815201, 395079974],
  [3064423718, 1889688313],
  [4234382110, 3768347444],
  [987286576, 4273731830],
  [463793981, 2771986878],
  [4238845607, 187268760],
  [512092678, 2274586768],
  [605688858, 4237181397],
  [1888535404, 3338406591],
  [3975836502, 3168313246],
  [1103951681, 1534064100],
  [3873941705, 2930128474],
  [3294317331, 231054968],
  [1189367373, 788836012],
  [2800867221, 2301017134],
  [4285812959, 3982217027],
  [1283424698, 2307386126],
  [2037438600, 2788661668],
];

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** 32-bit FNV-1a over the UTF-16 code units of the text. */
export function fnv1a32(text: string): number {
  let hash = FNV_OFFSET;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), FNV_PRIME) >>> 0;
  }
  return hash;
}

/** `(a * x) mod p` without leaving exact double arithmetic: x is split into two 16-bit halves. */
function mulMod(a: number, x: number): number {
  const high = x >>> 16;
  const low = x & 0xffff;
  const shifted = ((a * high) % MINHASH_MODULUS) * 65536;
  return (shifted + a * low) % MINHASH_MODULUS;
}

/** The permuted hash `(a * x + b) mod p`. */
export function permutedHash(coefficient: readonly [number, number], x: number): number {
  return (mulMod(coefficient[0], x) + coefficient[1]) % MINHASH_MODULUS;
}

/** Lower-cases and collapses whitespace. */
export function normaliseForLeakage(text: string): string {
  return normaliseWhitespace(text).toLowerCase();
}

/**
 * The word 13-grams of a text, deduplicated. A text with fewer than 13 words is one shingle; an
 * empty text has none.
 */
export function wordShingles(text: string): ReadonlySet<string> {
  const normalised = normaliseForLeakage(text);
  if (normalised.length === 0) {
    return new Set();
  }
  const words = normalised.split(' ');
  if (words.length < LEAKAGE_SHINGLE_WORDS) {
    return new Set([words.join(' ')]);
  }
  const shingles = new Set<string>();
  for (let index = 0; index + LEAKAGE_SHINGLE_WORDS <= words.length; index += 1) {
    shingles.add(words.slice(index, index + LEAKAGE_SHINGLE_WORDS).join(' '));
  }
  return shingles;
}

/** Per-permutation minimum of the shingle hashes; null for a text with no shingles. */
export function minhashSignature(text: string): readonly number[] | null {
  const shingles = wordShingles(text);
  if (shingles.size === 0) {
    return null;
  }
  const hashes = [...shingles].map((shingle) => fnv1a32(shingle));
  return MINHASH_COEFFICIENTS.map((coefficient) => {
    let minimum = Number.POSITIVE_INFINITY;
    for (const hash of hashes) {
      const permuted = permutedHash(coefficient, hash);
      if (permuted < minimum) {
        minimum = permuted;
      }
    }
    return minimum;
  });
}

/** Equal slots divided by 128; zero when either signature is missing. */
export function estimateJaccard(a: readonly number[] | null, b: readonly number[] | null): number {
  if (a === null || b === null || a.length !== b.length || a.length === 0) {
    return 0;
  }
  let equal = 0;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] === b[index]) {
      equal += 1;
    }
  }
  return equal / a.length;
}

/** MinHash estimate of the Jaccard similarity of the 13-word shingle sets of two texts. */
export function textSimilarity(a: string, b: string): number {
  return estimateJaccard(minhashSignature(a), minhashSignature(b));
}

export type LeakageQuestion = { id: string; question: string };
export type LeakageCorpusText = { ref: string; text: string };

export type QuestionLeakage = {
  questionId: string;
  leaked: boolean;
  /** The highest estimated similarity to any corpus text. */
  maxSimilarity: number;
  /** The corpus text with that similarity; null when none overlaps. */
  matchedRef: string | null;
};

/** Compares every question with every corpus text; a similarity of 0.80 or more marks it leaked. */
export function detectQuestionLeakage(
  questions: readonly LeakageQuestion[],
  corpus: readonly LeakageCorpusText[],
): readonly QuestionLeakage[] {
  const corpusSignatures = corpus.map((entry) => ({
    ref: entry.ref,
    signature: minhashSignature(entry.text),
  }));
  return questions.map((question) => {
    const signature = minhashSignature(question.question);
    let maxSimilarity = 0;
    let matchedRef: string | null = null;
    for (const entry of corpusSignatures) {
      const similarity = estimateJaccard(signature, entry.signature);
      if (similarity > maxSimilarity) {
        maxSimilarity = similarity;
        matchedRef = entry.ref;
      }
    }
    return {
      questionId: question.id,
      leaked: maxSimilarity >= LEAKAGE_THRESHOLD,
      maxSimilarity,
      matchedRef,
    };
  });
}
