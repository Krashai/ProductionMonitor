import math
import snap7
from snap7.util import get_real, get_int, get_bool, get_dint, get_string

def decode_tag_value(raw_data: bytearray, offset: int, tag_type: str, bit: int = 0):
    """Dekoduje surowe dane ze sterownika PLC na odpowiedni typ Pythona."""
    try:
        t_type = tag_type.upper()
        if t_type == "REAL":
            value = get_real(raw_data, offset)
            # NaN i nieskończoność (zły offset, pusta pamięć) psują JSON całej
            # listy sterowników, więc traktujemy je jak brak odczytu.
            return value if math.isfinite(value) else None
        elif t_type == "INT":
            return get_int(raw_data, offset)
        elif t_type == "DINT":
            return get_dint(raw_data, offset)
        elif t_type == "BOOL":
            # W S7 bity są adresowane jako bajt.bit (np. DB1.DBX0.0)
            return get_bool(raw_data, offset, bit)
        elif t_type == "STRING":
            # S7 String ma 2 bajty nagłówka (max len, actual len)
            return get_string(raw_data, offset)
        return None
    except Exception as e:
        print(f"Błąd dekodowania tagu {tag_type} na offset {offset} bit {bit}: {e}")
        return None


# Ile bajtów zajmuje tag. Okno nie może wystawać poza ostatni tag, bo sterownik
# odrzuca cały odczyt, gdy blok danych kończy się wcześniej.
# STRING: 2 bajty nagłówka + do 254 znaków.
TYPE_SIZES = {"BOOL": 1, "INT": 2, "DINT": 4, "REAL": 4, "STRING": 256}


def compute_read_window(tags) -> tuple[int, int]:
    """Zwraca (start, długość) najmniejszego okna DB pokrywającego wszystkie tagi.

    Dekodowanie musi używać `tag.offset - start`, bo bufor zaczyna się w `start`.
    """
    if not tags:
        raise ValueError("compute_read_window: brak tagów")
    start = min(t.offset for t in tags)
    end = max(t.offset + TYPE_SIZES.get(t.type.upper(), 4) for t in tags)
    return start, end - start
