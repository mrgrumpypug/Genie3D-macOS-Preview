"""
classifier.py — Fast, deterministic, zero-VRAM geometric classifier & user intent parser.

Categorizes user prompts into geometric classes and detects explicit camera viewpoint requests.
"""

import re
from typing import Tuple, List, Optional
from .data_model import ObjectClass

# Explicit camera viewpoint regexes (case-insensitive, more specific phrases first)
EXPLICIT_VIEW_PATTERNS = [
    ("rear_three_quarter", re.compile(r"\b(rear[\s\-]+three[\s\-]+quarter|back[\s\-]+three[\s\-]+quarter|rear[\s\-]+3/4|back[\s\-]+3/4)\b", re.IGNORECASE)),
    ("three_quarter", re.compile(r"\b(front[\s\-]+three[\s\-]+quarter|front[\s\-]+3/4|three[\s\-]+quarter|3/4[\s\-]+view|3/4[\s\-]+angle|isometric)\b", re.IGNORECASE)),
    ("front", re.compile(r"\b(front[\s\-]+view|front[\s\-]+facing|frontal|straight[\s\-]+on|direct[\s\-]+front|face[\s\-]+on|from\s+the\s+front)\b", re.IGNORECASE)),
    ("side", re.compile(r"\b(side[\s\-]+view|side[\s\-]+profile|profile[\s\-]+view|direct[\s\-]+side|from\s+the\s+side|lateral[\s\-]+view)\b", re.IGNORECASE)),
    ("rear", re.compile(r"\b(rear[\s\-]+view|back[\s\-]+view|from\s+behind|from\s+the\s+back)\b", re.IGNORECASE)),
    ("top", re.compile(r"\b(top[\s\-]+view|top[\s\-]+down|overhead[\s\-]+view|birds[\s\-]+eye)\b", re.IGNORECASE)),
]

# Geometric classification lexicons
LEXICON_VEHICLE_PRIMARY = {
    "car", "cars", "automobile", "automobiles", "vehicle", "vehicles", "truck", "trucks",
    "van", "vans", "train", "trains", "locomotive", "boat", "boats", "ship", "ships",
    "yacht", "yachts", "submarine", "airplane", "airplanes", "aircraft", "jet", "jets",
    "plane", "planes", "spacecraft", "spaceship", "spaceships", "bus", "buses", "motorcycle",
    "motorcycles", "motorbike", "bike", "bikes", "bicycle", "bicycles", "scooter", "sofa",
    "sofas", "couch", "couches", "bench", "table", "tables", "desk", "desks", "limousine",
    "sedan", "coupe", "suv", "wagon", "pickup", "trailer", "bulldozer", "excavator", "tank",
    "speeder", "carriage", "canoe", "kayak", "speedboat", "tractor", "sports car", "race car",
    "delivery van", "pickup truck", "fighter jet"
}

LEXICON_HUMANOID_PRIMARY = {
    "human", "person", "man", "men", "woman", "women", "child", "boy", "girl",
    "robot", "robots", "cyborg", "android", "androids", "humanoid", "warrior", "knight",
    "soldier", "astronaut", "astronauts", "wizard", "hero", "superhero", "figurine",
    "action figure", "mecha", "doll", "character", "pilot", "ninja", "dancer", "statue",
    "humanoid robot", "spaceman"
}

LEXICON_QUADRUPED_PRIMARY = {
    "dog", "dogs", "puppy", "puppies", "cat", "cats", "kitten", "kittens", "horse", "horses",
    "pony", "lion", "lions", "tiger", "tigers", "bear", "bears", "wolf", "wolves", "fox",
    "foxes", "elephant", "elephants", "deer", "giraffe", "cow", "cows", "bull", "sheep",
    "goat", "dragon", "dragons", "monster", "monsters", "beast", "reptile", "lizard",
    "dinosaur", "dinosaurs", "creature", "creatures", "quadruped", "rabbit", "rabbits",
    "bunny", "turtle", "turtles", "tortoise", "panda", "pandas", "cheetah", "leopard",
    "zebra", "camel", "pig", "boar", "rhino", "hippopotamus"
}

LEXICON_ROTATIONAL_PRIMARY = {
    "bottle", "bottles", "vase", "vases", "pot", "pots", "jar", "jars", "mug", "mugs",
    "cup", "cups", "glass", "chalice", "bowl", "bowls", "urn", "thermos", "lamp",
    "lamps", "flask", "canister", "pitcher", "goblet", "jug", "teapot", "candle",
    "candlestick", "bell", "barrel", "keg", "saucer", "wine bottle", "potion bottle"
}

LEXICON_THIN_PLANAR_PRIMARY = {
    "monitor", "monitors", "screen", "screens", "tv", "television", "display", "displays",
    "tablet", "tablets", "ipad", "phone", "phones", "smartphone", "sign", "signs",
    "signboard", "billboard", "poster", "posters", "card", "cards", "door", "doors",
    "window", "windows", "painting", "panel", "panels", "coin", "coins", "disc", "discs",
    "medallion", "plaque", "banner", "mirror", "board", "playing card"
}

LEXICON_FRONT_DOMINANT_PRIMARY = {
    "mask", "masks", "shield", "shields", "badge", "badges", "emblem", "emblems",
    "crest", "medal", "medals", "clock", "clocks", "watch", "watches", "dial",
    "speaker", "speakers", "guitar", "guitars", "violin", "genie lamp", "lamp concept",
    "buckle", "facade", "brooch", "pendant", "tribal mask"
}

LEXICON_ORGANIC_SCULPTURAL_PRIMARY = {
    "sculpture", "crystal", "crystals", "mineral", "rock", "rocks", "stone", "stones",
    "coral", "tree", "trees", "bonsai", "mushroom", "mushrooms", "flower", "flowers",
    "plant", "plants", "geode", "asteroid", "meteorite", "stalagmite", "mountain"
}


def parse_explicit_view_intent(prompt: str) -> Optional[str]:
    """
    Checks if the user prompt contains an explicit camera or view request.
    Returns the view keyword ('front', 'side', 'three_quarter', 'rear_three_quarter', 'rear', 'top') or None.
    """
    for view_name, pattern in EXPLICIT_VIEW_PATTERNS:
        if pattern.search(prompt):
            return view_name
    return None


def classify_geometric_category(prompt: str) -> Tuple[ObjectClass, float, List[str]]:
    """
    Classifies the prompt into one of the core geometric object classes using
    token and lexical matching. Returns (ObjectClass, confidence, tags).
    """
    cleaned = prompt.lower()
    words = set(re.findall(r"\b[a-z0-9\-_/]+\b", cleaned))

    def score_lexicon(lexicon: set, weight_multiplier: float = 1.0) -> float:
        score = 0.0
        for item in lexicon:
            if " " in item:
                if item in cleaned:
                    score += 3.0 * weight_multiplier
            elif item in words:
                score += 2.0 * weight_multiplier
        return score

    # Primary whole entities carry higher weight than secondary surface parts
    scores = {
        ObjectClass.VEHICLE_ELONGATED: score_lexicon(LEXICON_VEHICLE_PRIMARY, 1.3),
        ObjectClass.HUMANOID_ARTICULATED: score_lexicon(LEXICON_HUMANOID_PRIMARY, 1.3),
        ObjectClass.QUADRUPED_CREATURE: score_lexicon(LEXICON_QUADRUPED_PRIMARY, 1.3),
        ObjectClass.ROTATIONAL_SYMMETRIC: score_lexicon(LEXICON_ROTATIONAL_PRIMARY, 1.1),
        ObjectClass.FRONT_DOMINANT: score_lexicon(LEXICON_FRONT_DOMINANT_PRIMARY, 1.1),
        ObjectClass.THIN_PLANAR: score_lexicon(LEXICON_THIN_PLANAR_PRIMARY, 1.0),
        ObjectClass.ORGANIC_SCULPTURAL: score_lexicon(LEXICON_ORGANIC_SCULPTURAL_PRIMARY, 1.0),
    }

    best_class, best_score = max(scores.items(), key=lambda x: x[1])

    if best_score < 1.0:
        return ObjectClass.GENERIC, 0.5, ["generic_fallback"]

    confidence = min(0.95, 0.65 + 0.10 * best_score)
    return best_class, confidence, [f"detected_{best_class.value}"]
