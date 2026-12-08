"""Exercise the supported frozen V8.3 reader, including its historical hashes.

This reconstructs a small V8.3 fixture with the supplied immutable reader;
it does not claim to be an independently captured historical publication.
The actual unmodified V8.4 10k publication is tested by verify_thai_revision.py.
"""
from dataclasses import replace
from pathlib import Path
import random
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import gen_thai as public
import thai_generator_v8 as frozen
import thai_address_profiles as address


class HistoricalV83Tests(unittest.TestCase):
    def test_reconstructed_detailed_pair_and_suffix_use_original_v83_semantics(self):
        original, seed = frozen.generate_records(total=17, seed=42)
        config = frozen.GenerationConfig(address_profile="detailed", address_model=address.LEGACY_PROFILE_VERSION)
        context = replace(frozen._default_generation_context(), config=config)
        batch = frozen.BatchMetadata(config, len(original), seed, context.fingerprint)
        records = []
        for r in original:
            village = r.address_metadata.village
            components = address.generate_components(r.location.subdistrict_code,
                None if village is None else village.moo_number, random.Random(r.address_metadata.components.site_number),
                profile_version=address.LEGACY_PROFILE_VERSION)
            metadata = frozen.AddressMetadata(components, village)
            text = frozen.format_address1(metadata, r.location, address_profile="detailed",
                                          address_model=address.LEGACY_PROFILE_VERSION)
            records.append(replace(r, address_metadata=metadata, address1=text, batch=batch))
        for key, value in frozen.V83_SOURCE_HASHES.items():
            self.assertEqual(value, context.source_hashes[key])
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "q.txt", Path(temp) / "p.jsonl"
            frozen.save_queue(records, *pair, seed=seed, context=context)
            public.validate_queue_pair(*pair, expected_total=17, semantic=True)
            q = pair[0].read_text(encoding="utf8").splitlines()
            p = pair[1].read_text(encoding="utf8").splitlines()
            pair[0].write_text("\n".join(q[7 * 3:]) + "\n", encoding="utf8")
            pair[1].write_text("\n".join(p[3:]) + "\n", encoding="utf8")
            public.validate_queue_pair(*pair, expected_total=14, semantic=True)


if __name__ == "__main__":
    unittest.main()
