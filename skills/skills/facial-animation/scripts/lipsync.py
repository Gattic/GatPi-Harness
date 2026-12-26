"""Mouth animation from a voice line, with the blending that real speech has, and lips that close on the frame.

    blender -b --python lipsync.py -- face.blend out.blend TIMING [--audio line.wav] [--start 1] [--action talk]
    TIMING is one of
      line.TextGrid | line.json | line.tsv     sound timings: Montreal Forced Aligner, Rhubarb, or rows of start, end, sound
      --audio line.wav --text "what is said"   no timings: aligned here (good for blocking and for lines up to about 15 s)
      --audio line.wav                         nothing but the sound: jaw follows loudness (crowds, creatures, placeholders)
    [--map facemap.json] [--mesh NAME] [--open 1.0] [--lips 1.0] [--lead 0.04] [--phones auto|arpabet|ipa|sampa|rhubarb|viseme] [--timing-out x.json]

How the mouth is made: every sound pulls on jaw, rounding, spreading and closure with its own force and reach. K takes the lips of its
neighbours, OO rounds the lips before its consonant ends, S insists on a nearly shut jaw, and P, B, M close whatever stands next to them.
Each closure lands on at least one whole frame, because a 60 ms closure otherwise falls between two frames and the line looks dubbed.
"""
import argparse
import json
import math
import os
import re
import sys
import wave

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np

import bl
import facemap as fm

ARPA = {"AA": "AA", "AE": "AA", "AH": "K+", "AO": "O", "AW": "AA>U", "AY": "AA>I", "B": "MBP", "CH": "CH", "D": "L", "DH": "TH", "EH": "E", "ER": "R", "EY": "E>I", "F": "FV",
        "G": "K", "HH": "K", "IH": "I", "IY": "I", "JH": "CH", "K": "K", "L": "L", "M": "MBP", "N": "L", "NG": "K", "OW": "O>U", "OY": "O>I", "P": "MBP", "R": "R", "S": "S",
        "SH": "CH", "T": "L", "TH": "TH", "UH": "U", "UW": "U", "V": "FV", "W": "U", "Y": "I", "Z": "S", "ZH": "CH"}
IPA = {"tʃ": "CH", "dʒ": "CH", "aɪ": "AA>I", "aʊ": "AA>U", "ɔɪ": "O>I", "eɪ": "E>I", "oʊ": "O>U", "əʊ": "O>U", "ɑ": "AA", "a": "AA", "æ": "AA", "ɐ": "K+", "ʌ": "K+", "ə": "K+", "ɜ": "R", "ɝ": "R",
       "ɚ": "R", "ɔ": "O", "o": "O", "ɒ": "O", "ø": "U", "œ": "O", "u": "U", "ʊ": "U", "y": "U", "ʏ": "U", "w": "U", "ʍ": "U", "ɥ": "U", "ɛ": "E", "e": "E", "i": "I", "ɪ": "I", "ɨ": "I", "j": "I",
       "p": "MBP", "b": "MBP", "m": "MBP", "f": "FV", "v": "FV", "ʋ": "FV", "θ": "TH", "ð": "TH", "s": "S", "z": "S", "ts": "S", "ʃ": "CH", "ʒ": "CH", "ɕ": "CH", "t": "L", "d": "L", "n": "L", "l": "L",
       "ɫ": "L", "ɾ": "L", "ʎ": "L", "ɲ": "L", "ɹ": "R", "r": "R", "ɻ": "R", "k": "K", "g": "K", "ɡ": "K", "ŋ": "K", "h": "K", "ɦ": "K", "x": "K", "ɣ": "K", "ʁ": "K", "ʀ": "K", "ʔ": "K", "q": "K", "ħ": "K"}
SAMPA = {"aI": "AA>I", "aU": "AA>U", "OI": "O>I", "eI": "E>I", "oU": "O>U", "@U": "O>U", "tS": "CH", "dZ": "CH", "o@": "O>R", "O@": "O>R", "A@": "AA>R", "e@": "E>R", "i@": "I>R", "aa": "AA", "A": "AA", "a": "AA",
         "{": "AA", "V": "K+", "@": "K+", "@2": "K+", "a#": "K+", "3": "R", "r=": "R", "O": "O", "0": "O", "o": "O", "u": "U", "U": "U", "w": "U", "y": "U", "E": "E", "e": "E", "i": "I", "I": "I", "I#": "I",
         "I2": "I", "j": "I", "p": "MBP", "b": "MBP", "m": "MBP", "f": "FV", "v": "FV", "T": "TH", "D": "TH", "s": "S", "z": "S", "S": "CH", "Z": "CH", "t": "L", "d": "L", "n": "L", "l": "L", "4": "L", "t#": "L",
         "r": "R", "k": "K", "g": "K", "N": "K", "h": "K", "x": "K", "?": "K"}
RHUBARB = {"A": "MBP", "B": "S", "C": "E", "D": "AA", "E": "O", "F": "U", "G": "FV", "H": "L", "X": "rest"}
QUIET = {"", "sil", "sp", "spn", "_", "_:", "x", "pau", "<eps>", "silence", "rest", "|"}

# how hard a sound pulls (jaw, rounding, spreading, everything else) and how far it reaches before and after, in seconds
PULL = {"rest": (0.8, 0.8, 0.8, 0.8), "MBP": (0.7, 0.15, 0.3, 3), "AA": (1.6, 0.8, 0.8, 1), "E": (1.1, 0.9, 1, 1), "I": (1, 1.2, 1.3, 1), "O": (1.2, 1.8, 1, 1), "U": (1, 2.2, 1, 1), "FV": (1.4, 0.3, 0.5, 2.5),
        "TH": (0.9, 0.3, 0.6, 1.4), "L": (0.5, 0.2, 0.4, 0.6), "S": (1.8, 0.45, 0.8, 1), "CH": (1.8, 1.6, 0.8, 1), "R": (0.7, 1.1, 0.7, 0.8), "K": (0.3, 0.1, 0.15, 0.3)}
REACH = {"U": (0.10, 0.07), "O": (0.08, 0.07), "CH": (0.08, 0.05), "AA": (0.06, 0.07), "rest": (0.05, 0.10), "MBP": (0.04, 0.03), "FV": (0.045, 0.035)}
ROUND, SPREAD, OPENING = ("mouthFunnel", "mouthPucker"), ("mouthStretch", "mouthSmile", "mouthDimple"), ("jawOpen", "mouthFunnel", "mouthLowerDown", "mouthUpperUp", "mouthShrugUpper", "tongueOut")


# ------------------------------------------------------------------ reading timings

def read_timing(path):
    """[(start, end, sound)] from TextGrid, JSON or a table."""
    with open(path, encoding="utf-8-sig") as f:
        text = f.read()
    if path.lower().endswith(".textgrid"):
        tiers = re.split(r"(?m)^\s*item \[\d+\]:", text)[1:] or [text]
        pick = next((t for t in tiers if re.search(r'name = "[^"]*phone', t)), tiers[-1])
        return [(float(a), float(b), c) for a, b, c in re.findall(r'xmin = ([\d.]+)\s+xmax = ([\d.]+)\s+text = "([^"]*)"', pick)]
    if path.lower().endswith(".json"):
        d = json.loads(text)
        d = d.get("mouthCues", d.get("phones", d.get("tiers", {}).get("phones", {}).get("entries", []))) if isinstance(d, dict) else d
        pick = lambda r: next(str(r[k]) for k in ("phone", "value", "viseme", "sound", "label", "text") if k in r)
        return [(float(r[0]), float(r[1]), str(r[2])) if isinstance(r, (list, tuple)) else (float(r["start"]), float(r["end"]), pick(r)) for r in d]
    rows = [re.split(r"[\t,; ]+", x.strip()) for x in text.splitlines() if x.strip() and not x.startswith("#")]
    if rows and len(rows[0]) == 2:                                   # Rhubarb's own table: start, shape
        t = [(float(a), b) for a, b in rows]
        return [(a, b, s) for (a, s), (b, _) in zip(t, t[1:] + [(t[-1][0] + 0.1, "")])]
    return [(float(r[0]), float(r[1]), r[2] if len(r) > 2 else "") for r in rows if re.match(r"^[\d.]+$", r[0])]


def guess_set(rows):
    s = {x[2] for x in rows} - QUIET
    if s <= set(RHUBARB):
        return "rhubarb"
    if s <= set(fm.RECIPES):
        return "viseme"
    if any(re.fullmatch(r"[A-Z]{2}[012]?", x) for x in s):
        return "arpabet"
    if any(ord(c) > 127 for x in s for c in x):
        return "ipa"
    return "sampa"


def to_visemes(rows, kind="auto"):
    """[(start, end, viseme, stress)] and the sounds that were not understood."""
    kind = guess_set(rows) if kind == "auto" else kind
    out, odd = [], set()
    for a, b, s in rows:
        if s.lower() in QUIET and not (kind == "rhubarb" and s != "X" and s):
            v, stress = "rest", 0
        else:
            stress = 1 if re.search(r"1$|^'|ˈ", s) else 0
            c = re.sub(r"[ˈˌ',%\d]" if kind == "arpabet" else r"[ˈˌ',%]", "", s) if kind in ("arpabet", "ipa", "sampa") else s
            if kind == "arpabet":
                v = ARPA.get(c.upper())
            elif kind == "ipa":
                c = re.sub(r"[ːˑ̯̩̃ʰʲʷ̥͡]", "", c)
                v = IPA.get(c) or IPA.get(c[:2]) or IPA.get(c[:1])
            elif kind == "sampa":
                c = c.rstrip(":~`")
                v = SAMPA.get(c) or SAMPA.get(c[:2]) or SAMPA.get(c[:1])
            else:
                v = RHUBARB.get(c) if kind == "rhubarb" else c if c in fm.RECIPES else None
            if v is None:
                odd.add(s)
                v = "K"
        if ">" in v:                                                 # a diphthong is two mouths
            x, y = v.split(">")
            out += [(a, a + 0.6 * (b - a), x, stress), (a + 0.6 * (b - a), b, y, 0)]
        else:
            out.append((a, b, v, stress))
    return out, odd, kind


# ------------------------------------------------------------------ sound

def read_wav(path):
    try:
        w = wave.open(path, "rb")
    except (wave.Error, EOFError) as e:
        sys.exit(f"STOP: {path}: {e}. Needs plain PCM: ffmpeg -i in.mp3 -ac 1 -ar 16000 -c:a pcm_s16le out.wav")
    n, ch, width, sr = w.getnframes(), w.getnchannels(), w.getsampwidth(), w.getframerate()
    raw = w.readframes(n)
    if width == 3:
        x = np.frombuffer(raw, np.uint8).reshape(-1, 3)
        x = (x[:, 0].astype(np.int32) << 8 | x[:, 1].astype(np.int32) << 16 | x[:, 2].astype(np.int32) << 24) / 2 ** 31
    else:
        x = np.frombuffer(raw, {1: np.uint8, 2: np.int16, 4: np.int32}[width]).astype(float)
        x = (x - 128) / 128 if width == 1 else x / 2 ** (8 * width - 1)
    return x.reshape(-1, ch).mean(1), sr


def hear(x, sr, hop=0.01):
    """Per 10 ms: loudness 0..1 (of this line), and twelve numbers for the colour of the sound."""
    n, h = int(0.025 * sr), int(hop * sr)
    count = max(1, (len(x) - n) // h + 1)
    F = np.stack([x[i * h:i * h + n] for i in range(count)]) * np.hanning(n)
    P = np.abs(np.fft.rfft(F, 1024 if n <= 1024 else 2048)) ** 2
    hz = np.fft.rfftfreq(1024 if n <= 1024 else 2048, 1 / sr)
    mel = lambda f: 2595 * np.log10(1 + f / 700)
    edge = np.linspace(mel(80), mel(min(7600, sr / 2)), 24)
    B = np.stack([np.clip(np.minimum((mel(hz) - a) / (b - a), (c - mel(hz)) / (c - b)), 0, None) for a, b, c in zip(edge, edge[1:], edge[2:])], 1)
    logs = np.log(P @ B + 1e-10)
    k = np.arange(logs.shape[1])
    cep = np.stack([(logs * np.cos(math.pi * q * (k + 0.5) / len(k))).mean(1) for q in range(1, 13)], 1)
    db = 10 * np.log10(P.sum(1) + 1e-10)
    lo, hi = np.percentile(db, 5), np.percentile(db, 95)
    loud = np.clip((db - max(lo, hi - 45)) / max(hi - max(lo, hi - 45), 1e-6), 0, 1.2)
    high = (P[:, hz > 3000].sum(1) / (P.sum(1) + 1e-12))
    low = (P[:, hz < 500].sum(1) / (P.sum(1) + 1e-12))
    return loud, high, low, cep


LETTERS = [("tion", "SH AH N"), ("ough", "AO"), ("igh", "AY"), ("tch", "CH"), ("ch", "CH"), ("sh", "SH"), ("th", "TH"), ("ph", "F"), ("wh", "W"), ("ck", "K"), ("ng", "NG"), ("qu", "K W"), ("oo", "UW"), ("ee", "IY"),
           ("ea", "IY"), ("ou", "AW"), ("ow", "OW"), ("oa", "OW"), ("ai", "EY"), ("ay", "EY"), ("oi", "OY"), ("oy", "OY"), ("au", "AO"), ("aw", "AO"), ("er", "ER"), ("ir", "ER"), ("ur", "ER"), ("ar", "AA R"), ("or", "AO R"),
           ("a", "AE"), ("b", "B"), ("c", "K"), ("d", "D"), ("e", "EH"), ("f", "F"), ("g", "G"), ("h", "HH"), ("i", "IH"), ("j", "JH"), ("k", "K"), ("l", "L"), ("m", "M"), ("n", "N"), ("o", "AO"), ("p", "P"), ("q", "K"),
           ("r", "R"), ("s", "S"), ("t", "T"), ("u", "AH"), ("v", "V"), ("w", "W"), ("x", "K S"), ("y", "IY"), ("z", "Z")]


def spell(word, book):
    """ARPAbet for a word: from the CMU dictionary if there is one, else from its letters."""
    if word in book:
        return list(book[word][0]), True
    out, w = [], re.sub(r"(?<=[^aeiou])e$", "", re.sub(r"(.)\1", r"\1", word) if not re.search("oo|ee", word) else word)
    while w:
        for k, v in LETTERS:
            if w.startswith(k):
                out += v.split()
                w = w[len(k):]
                break
        else:
            w = w[1:]
    return out, False


#              loudness, share above 3 kHz, share below 500 Hz that a class of sound is expected to have, and its usual length
CLASS = {"vowel": (0.92, 0.03, 0.5, 0.10), "nasal": (0.75, 0.02, 0.85, 0.07), "glide": (0.82, 0.03, 0.65, 0.06), "stop": (0.35, 0.2, 0.5, 0.07), "hiss": (0.6, 0.75, 0.08, 0.10), "soft": (0.45, 0.3, 0.4, 0.07), "quiet": (0.0, 0.15, 0.5, 0.2)}
KIND = {**dict.fromkeys("AA AE AH AO AW AY EH ER EY IH IY OW OY UH UW".split(), "vowel"), **dict.fromkeys("M N NG".split(), "nasal"), **dict.fromkeys("L R W Y".split(), "glide"),
        **dict.fromkeys("B D G K P T".split(), "stop"), **dict.fromkeys("S Z SH ZH CH JH".split(), "hiss"), **dict.fromkeys("F V TH DH HH".split(), "soft")}


def align(x, sr, text):
    """Rows (start, end, ARPAbet) for a spoken text: a small hidden Markov aligner that learns the voice from the line itself."""
    try:
        import cmudict
        book = cmudict.dict()
    except ImportError:
        book = {}
    words = re.findall(r"[a-z']+|[.,;:!?—-]+", text.lower().replace("’", "'"))
    states, guessed = [("sil", None)], []
    for w in words:
        if not re.match(r"[a-z]", w):
            states.append(("sil", None))
            continue
        ph, known = spell(w.strip("'"), book)
        if not known:
            guessed.append(w)
        states += [(p, w) for p in ph] + [("sp", None)]
    states.append(("sil", None))
    states = [s for i, s in enumerate(states) if not (s[1] is None and i and states[i - 1][1] is None and i < len(states) - 1 and s[0] == "sp")]
    loud, high, low, cep = hear(x, sr)
    T, N = len(loud), len(states)
    base = [re.sub(r"\d", "", s) for s, _ in states]
    kinds = [KIND.get(b, "quiet") for b in base]
    X = np.c_[loud, high, low]
    want = np.array([CLASS[k][:3] for k in kinds])
    spread = np.array([0.22, 0.25, 0.3])
    optional = np.array([w is None for _, w in states])
    length = np.array([CLASS[k][3] * (1.25 if re.search("1", s) or b in ("AW", "AY", "OY", "OW", "EY") else 1) for k, b, (s, _) in zip(kinds, base, states)]) / 0.01
    speech = (~optional) @ length
    length = np.where(optional, length, length * min(1.6, max(0.5, (loud > 0.25).sum() / max(speech, 1))))
    C = (cep - cep.mean(0)) / (cep.std(0) + 1e-6)
    extra = np.zeros((T, N))
    for turn in range(4):
        cost = (((X[:, None] - want[None]) / spread) ** 2).sum(2) * 0.5 + extra
        # best path through the states with an explicit wish for each length (segmental Viterbi)
        cum = np.r_[np.zeros((1, N)), np.cumsum(cost, 0)]
        best = np.full((N + 1, T + 1), np.inf)
        back = np.zeros((N + 1, T + 1), int)
        best[0, 0] = 0
        for i in range(N):
            if optional[i]:
                best[i + 1] = best[i]                                 # a pause may be missing
                back[i + 1] = np.arange(T + 1)
            top = T if optional[i] else int(min(T, length[i] * 4 + 8))
            for d in range(2 if not optional[i] else 3, top + 1):
                p = 0.0 if optional[i] else 1.6 * math.log(d / length[i]) ** 2
                c = best[i, :T + 1 - d] + cum[d:, i] - cum[:T + 1 - d, i] + p
                at = np.arange(d, T + 1)
                win = c < best[i + 1, d:]
                best[i + 1, at[win]] = c[win]
                back[i + 1, at[win]] = at[win] - d
        if not np.isfinite(best[N, T]):
            sys.exit("STOP: the text has more sounds than the recording has room for: check that both belong together")
        cut, t = [T], T
        for i in range(N, 0, -1):
            t = back[i, t]
            cut.append(t)
        cut = cut[::-1]
        # the voice itself: average colour of each kind of sound where it now lies, and of each vowel and hiss where there is enough
        groups = {}
        for i in range(N):
            if cut[i + 1] > cut[i]:
                for g in (kinds[i], base[i]):
                    groups.setdefault(g, []).append(C[cut[i]:cut[i + 1]])
        model = {g: (np.concatenate(v).mean(0), len(np.concatenate(v))) for g, v in groups.items()}
        extra = np.zeros((T, N))
        for i in range(N):
            if kinds[i] in model:
                k, kn = model[kinds[i]]
                own, on = model.get(base[i], (k, 0))
                m = (k * 15 + own * on) / (15 + on)
                extra[:, i] = 0.25 * ((C - m) ** 2).sum(1) / C.shape[1] * 4
    rows = [(cut[i] * 0.01 + 0.0075, cut[i + 1] * 0.01 + 0.0075, "" if states[i][1] is None else states[i][0]) for i in range(N) if cut[i + 1] > cut[i]]
    return rows, guessed


def from_sound(x, sr):
    """No text at all: loudness opens, brightness spreads, dullness rounds, dips shut."""
    loud, high, low, _ = hear(x, sr)
    k = np.hanning(9) / np.hanning(9).sum()
    e, b = np.convolve(loud, k, "same"), np.convolve(high, k, "same")
    dull = np.convolve(low, k, "same")
    rows = []
    marks = [0] + [i for i in range(2, len(e) - 2) if e[i] == e[i - 2:i + 3].min() and e[i] < 0.8 * max(e[max(0, i - 12):i + 13].max(), 1e-6)] + [len(e)]
    for a, c in zip(marks, marks[1:]):
        if c - a < 4:
            continue
        lv, br, du = e[a:c].max(), b[a:c].mean(), dull[a:c].mean()
        v = "rest" if lv < 0.25 else "S" if br > 0.4 else "AA" if lv > 0.85 and du < 0.7 else "O" if du > 0.8 else "E"
        rows.append((a * 0.01, c * 0.01, v))
        if v != "rest" and c < len(e) and e[c] < 0.35 * lv:
            rows[-1] = (a * 0.01, c * 0.01 - 0.05, v)
            rows.append((c * 0.01 - 0.05, c * 0.01 + 0.01, "MBP"))
    return rows


# ------------------------------------------------------------------ the mouth

def blend(vis, shapes, table, times, fps, loud=None, open_=1.0, lips_=1.0):
    """{shape key: values at times} and the closures [(index of frame, sound)]."""
    owner = {}
    for c, row in shapes.items():
        for s, _ in row:
            owner.setdefault(s, c)

    def group(s):
        c = re.sub("(Left|Right)$", "", owner.get(s, ""))
        return 0 if c == "jawOpen" else 1 if c in ROUND else 2 if c in SPREAD else 3
    targets = sorted({s for r in table.values() for s, _ in r})
    arkit = any(owner.get(s) == "jawOpen" for s in targets)
    n = len(times)
    num, den = {s: np.zeros(n) for s in targets}, {s: np.full(n, 1e-9) for s in targets}
    top = 1.0
    if loud is not None:
        vow = [v for a, b, v, _ in vis for v in [loud(a, b)] if v > 0.3]
        top = np.percentile(vow, 85) if vow else 1.0
    for a, b, v, stress in vis:
        weak = v == "K+"
        v = "E" if weak else v
        gain = 0.55 if weak else 1.15 if stress else 1.0
        if loud is not None and v in ("AA", "E", "I", "O", "U"):
            gain *= min(1.2, max(0.55, 0.35 + 0.65 * loud(a, b) / top))
        lead, lag = REACH.get(v, (0.05, 0.05))
        d = np.exp(-np.maximum(a - times, 0) / lead) * np.exp(-np.maximum(times - b, 0) / lag)
        short = min(1.0, 0.35 + (b - a) / 0.10)                       # nobody reaches a target in 30 ms
        row = dict(table.get(v) or [])
        for s in targets:
            g = group(s)
            pull = PULL[v][g] if arkit else (4.0 if v == "MBP" else PULL[v][3])
            pull *= short if v not in ("MBP", "FV", "rest") else 1
            k = {0: open_, 1: lips_, 2: lips_}.get(g, 1.0) if arkit else open_
            num[s] += d * pull * row.get(s, 0) * (gain if v != "FV" else 1) * k
            den[s] += d * pull
    out = {s: num[s] / den[s] for s in targets}
    # closures: on whole frames, whatever the frame rate
    c = np.zeros(n)
    hits = []
    for a, b, v, _ in vis:
        if v != "MBP":
            continue
        inside = [i for i in range(n) if a - 1e-6 <= times[i] <= b + 1e-6]
        near = int(np.argmin(np.abs(times - (a + b) / 2)))
        for i in inside[1:-1] if len(inside) > 3 else inside[:2] or [near]:
            c[i] = 1
        hits.append(near if near in inside or not inside else inside[0])
        c[near] = 1
    ramp = c.copy()
    for k, w in ((1, 0.55), (2, 0.12)) if fps < 40 else ((1, 0.8), (2, 0.5), (3, 0.2), (4, 0.05)):
        ramp[k:] = np.maximum(ramp[k:], c[:-k] * w)
        ramp[:-k] = np.maximum(ramp[:-k], c[k:] * w)
    if arkit:
        jaw = [s for s, _ in shapes["jawOpen"]]
        shut = [s for s, _ in shapes.get("mouthClose", [])]
        for s in targets:
            name = re.sub("(Left|Right)$", "", owner.get(s, ""))
            if s in jaw:
                out[s] = out[s] * (1 - ramp * (0.6 if shut else 1.0))      # the jaw need not shut: the lips do
            elif name in OPENING and name != "mouthFunnel":
                out[s] = out[s] * (1 - ramp)
            elif name == "mouthFunnel":
                out[s] = out[s] * (1 - 0.85 * ramp)
        for s in shut:
            out[s] = ramp * sum(out[j] for j in jaw)
        for s, w in table.get("MBP", []):
            if s not in shut:
                out[s] = np.maximum(out[s] * (1 - ramp), ramp * w)
    else:
        close = dict(table.get("MBP") or [])
        for s in targets:
            out[s] = out[s] * (1 - ramp) + ramp * close.get(s, 0)
    return out, hits


def seal(tracks, hits, ob, pairs, shapes):
    """On every closure frame, solve the shapes until the lips really touch on this face. Returns how many needed it."""
    kb = ob.data.shape_keys.key_blocks
    W = np.array(ob.matrix_world)[:3, :3]
    at = lambda k: np.array([list(kb[k].data[i].co) for i in pairs.ravel()]).reshape(-1, 2, 3) @ W.T
    rest = at(0)
    G0 = rest[:, 1] - rest[:, 0]
    names = [s for s in tracks if s in kb]
    G = {}
    for s in names:
        d = at(s) - rest
        G[s] = d[:, 1] - d[:, 0]
    width = max(np.median(np.linalg.norm(g, axis=1)) for g in G.values())
    gap = lambda w: np.median(np.linalg.norm(G0 + sum(w[s] * G[s] for s in names), axis=1)) - np.median(np.linalg.norm(G0, axis=1))
    shut = [s for s, _ in shapes.get("mouthClose", []) if s in G]
    press = {s for c in ("mouthPressLeft", "mouthPressRight", "mouthRollLower", "mouthRollUpper") for s, _ in shapes.get(c, [])}
    done = 0
    for h in hits:
        w = {s: float(tracks[s][h]) for s in names}
        if gap(w) < 0.012 * width:
            continue
        done += 1
        for _ in range(14):
            for s in shut:
                rest_ = G0 * 0 + sum(w[x] * G[x] for x in names if x != s)
                w[s] = float(np.clip(-(rest_ * G[s]).sum() / max((G[s] ** 2).sum(), 1e-20), 0, 1))
            if gap(w) < 0.012 * width:
                break
            for s in names:
                if s not in shut and s not in press:
                    w[s] *= 0.7
        for s in names:
            tracks[s][h] = w[s]
    return done


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("out")
    ap.add_argument("timing", nargs="?")
    ap.add_argument("--audio")
    ap.add_argument("--text")
    ap.add_argument("--map")
    ap.add_argument("--mesh")
    ap.add_argument("--phones", default="auto")
    ap.add_argument("--open", type=float, default=1.0, dest="open_", help="how far the jaw goes: 0.7 mumbling, 1 talk, 1.4 shouting or cartoon")
    ap.add_argument("--lips", type=float, default=1.0)
    ap.add_argument("--lead", type=float, default=0.04, help="seconds the mouth runs ahead of the sound")
    ap.add_argument("--start", type=int, default=1, help="frame on which the recording begins")
    ap.add_argument("--fps", type=float)
    ap.add_argument("--action", default="talk")
    ap.add_argument("--timing-out")
    a = ap.parse_args(bl.script_args())
    loud, guessed = None, []
    if a.audio:
        x, sr = read_wav(a.audio)
        e = hear(x, sr)[0]
        loud = lambda s, t: float(e[min(len(e) - 1, int(s * 100)):max(int(s * 100) + 1, int(t * 100))].max(initial=0))
    if a.timing:
        rows = read_timing(a.timing)
    elif a.audio and a.text:
        rows, guessed = align(x, sr, a.text)
        a.phones = "arpabet"
    elif a.audio:
        rows, a.phones = from_sound(x, sr), "viseme"
    else:
        sys.exit("STOP: give a timing file, or --audio with --text")
    if not rows:
        sys.exit("STOP: no sounds in " + str(a.timing))
    if a.timing_out:
        bl.write_json(a.timing_out, [{"start": round(s, 3), "end": round(t, 3), "phone": p} for s, t, p in rows])
    vis, odd, kind = to_visemes(rows, a.phones)
    bl.open_file(a.file)
    sc = bpy.context.scene
    if a.fps:
        sc.render.fps, sc.render.fps_base = round(a.fps), 1.0
    fps = sc.render.fps / sc.render.fps_base
    ob = fm.face_mesh(a.mesh)
    shapes, table = fm.load(ob, a.map)
    if sum(bool(r) for v, r in table.items() if v not in ("rest", "MBP")) < 4:
        sys.exit(f"STOP: {ob.name} has no mouth shapes this script knows. Run facemap.py --out map.json, fill in \"visemes\", pass --map")
    count = int(math.ceil((vis[-1][1] + 0.3) * fps)) + 1
    times = np.arange(count) / fps + a.lead
    vis.append((vis[-1][1], vis[-1][1] + 0.35, "rest", 0))
    tracks, hits = blend(vis, shapes, table, times, fps, loud, a.open_, a.lips)
    pairs = fm.lips(ob, {**shapes, **({"AA": table["AA"]} if table.get("AA") else {})})
    if pairs is not None:
        seal(tracks, hits, ob, pairs, shapes)
    w = fm.Writer(ob, a.action, a.start, count)
    for s, v in tracks.items():
        w.add([[s, 1.0]], v)
    keys, over = w.write()
    sc.frame_start, sc.frame_end = min(sc.frame_start, a.start), max(a.start + count - 1, 1)
    print(f"LIPS {a.action}: {len([v for v in vis if v[2] != 'rest'])} sounds ({kind}) over {vis[-2][1]:.2f} s, frames {a.start}-{a.start + count - 1} at {fps:g} fps, {len(tracks)} shapes, {keys} keys")
    if guessed:
        print(f"  spelled from letters, check them: {', '.join(guessed[:10])}  (pip install cmudict gives 126 000 English words)")
    if odd:
        print(f"  << sounds not understood, treated as neutral: {sorted(odd)}. Set --phones")
    if over:
        print(f"  << cut off at 1.0: {', '.join(f'{k} {v:.2f}' for k, v in over.items())}: lower --open or --lips")
    if a.audio:
        try:
            sc.sequence_editor_create()
            strips = sc.sequence_editor.strips if hasattr(sc.sequence_editor, "strips") else sc.sequence_editor.sequences
            for s in [s for s in strips if s.name == "voice"]:
                strips.remove(s)
            strips.new_sound("voice", os.path.abspath(a.audio), 1, a.start)
            sc.sync_mode = "AUDIO_SYNC"
        except Exception as e:                                       # a build without sound can still animate
            print(f"  sound strip not added ({type(e).__name__})")
    # look at the lips themselves
    if pairs is not None:
        gap = []
        for f in range(a.start, a.start + count):
            bl.set_frame(f)
            ev = ob.evaluated_get(bpy.context.evaluated_depsgraph_get())
            V = np.array([list(ob.matrix_world @ ev.data.vertices[i].co) for i in pairs.ravel()]).reshape(-1, 2, 3)
            gap.append(np.median(np.linalg.norm(V[:, 0] - V[:, 1], axis=1)))
        gap = np.array(gap)
        rest = np.median([np.linalg.norm(ob.matrix_world @ ob.data.shape_keys.key_blocks[0].data[i].co - ob.matrix_world @ ob.data.shape_keys.key_blocks[0].data[j].co) for i, j in pairs])
        wide = gap.max() - rest
        bad = [a.start + h for h in hits if gap[h] - rest > 0.08 * wide]
        turns, up, last = 0, True, gap[0]
        for g in gap:                                                 # openings of more than a tenth of the widest
            if up and g > last + 0.1 * wide:
                turns, up, last = turns + 1, False, g
            elif not up and g < last - 0.1 * wide:
                up, last = True, g
            else:
                last = min(last, g) if up else max(last, g)
        turns /= vis[-2][1]
        print(f"  lips: {len(hits) - len(bad)} of {len(hits)} closures shut on their frame; the mouth opens {turns:.1f} times a second")
        if bad:
            print(f"  << not shut at frames {bad[:12]}: the shapes for M B P do not bring the lips together (face_audit.py shows by how much)")
        if turns > 6:
            print("  << more than about 5 reads as flapping: lower --open, or merge unstressed syllables in the timing file")
    bl.set_frame(a.start)
    bl.save(a.out)
    print("SAVED " + a.out)


if __name__ == "__main__":
    main()
