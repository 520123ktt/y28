#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""下注引擎常驻入口"""
import asyncio
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import engine


def main():
    asyncio.run(engine.engine.start())


if __name__ == "__main__":
    main()
