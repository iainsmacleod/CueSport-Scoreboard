"""Run the local tracker: python -m tracker"""

from __future__ import annotations

import asyncio
import sys

from tracker.service import serve


def main() -> None:
    try:
        asyncio.run(serve())
    except KeyboardInterrupt:
        sys.exit(0)
    except OSError as exc:
        if getattr(exc, "winerror", None) == 10048 or exc.errno in (98, 10048):
            print("Table tracker is already running on port 8770.", flush=True)
            sys.exit(1)
        raise


if __name__ == "__main__":
    main()
