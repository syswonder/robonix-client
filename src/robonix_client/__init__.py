"""Robonix desktop WebUI client."""

from importlib.metadata import PackageNotFoundError, version

__all__ = ["__version__"]

try:
    __version__ = version("robonix-client")
except PackageNotFoundError:
    __version__ = "1.0.0"
