#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从影片播放页批量提取 m3u8 地址，输出成影视列表 JSON。

用法：
    python extract_vod.py https://apkuanghong.com/play/230-1-1.html
        # 默认输出为「影视名称.json」
    python extract_vod.py https://apkuanghong.com/video/230.html -o out.json --max 10
    python extract_vod.py <url> --start 11 --max 10 --check
    python extract_vod.py <url> --stdout   # 只打印到终端，不写文件

只依赖 Python 标准库。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from html import unescape
from urllib.parse import urljoin
from urllib.request import Request, urlopen

UA = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
    )
}


def get(url: str, timeout: int = 20) -> str:
    req = Request(url, headers=UA)
    with urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", "ignore")


def strip_tags(text: str) -> str:
    text = re.sub(r"<[^>]+>", " ", text)
    text = unescape(text).replace("\u00a0", " ")
    return re.sub(r"\s+", " ", text).strip().lstrip("\u3000").strip()


def parse_player_config(page: str) -> dict:
    match = re.search(r"var\s+player_aaaa\s*=\s*(\{.*?\})\s*</script>", page, re.S)
    if not match:
        raise ValueError("页面中没有找到 player_aaaa 播放配置")
    return json.loads(match.group(1))


def find_description(page: str) -> str:
    for pattern in (
        r'<span class="data"[^>]*>(.*?)</span>',
        r'<span class="sketch[^"]*"[^>]*>(.*?)</span>',
    ):
        match = re.search(pattern, page, re.S)
        if match:
            value = strip_tags(match.group(1))
            if value:
                return value
    match = re.search(r'<meta[^>]+name="description"[^>]+content="([^"]*)"', page, re.S)
    return strip_tags(match.group(1)) if match else ""


def label_value(page: str, label: str) -> str:
    """读取详情页里「分类：/地区：/年份：」这类标签后面的值。"""
    match = re.search(label + r"\s*[：:]\s*(.{0,300})", page, re.S)
    if not match:
        return ""
    value = strip_tags(match.group(1))
    value = re.split(
        r"\s+(?:分类|地区|年份|更新|主演|导演|类型|语言|评分)\s*[：:]", value
    )[0]
    return value.strip(" /|，,")


def episode_url_map(page: str, base: str, vid: int, sid: int) -> dict[int, str]:
    result: dict[int, str] = {}
    for match in re.finditer(r"/play/(\d+)-(\d+)-(\d+)\.html", page):
        if int(match.group(1)) == vid and int(match.group(2)) == sid:
            result[int(match.group(3))] = urljoin(base, match.group(0))
    return result


def probe(url: str) -> bool:
    """轻量探测 m3u8 是否可访问。"""
    try:
        req = Request(url, headers=UA, method="GET")
        req.add_header("Range", "bytes=0-0")
        with urlopen(req, timeout=12) as resp:
            return resp.status in (200, 206)
    except Exception:
        return False


def build(url: str, start: int, limit: int, check: bool) -> dict:
    first_page = get(url)

    match = re.search(r"/play/(\d+)-(\d+)-(\d+)\.html", url)
    if match:
        vid, sid, first_n = (int(match.group(i)) for i in (1, 2, 3))
        play_url = url
    else:
        match = re.search(r"/play/(\d+)-(\d+)-(\d+)\.html", first_page)
        if not match:
            raise ValueError("无法从页面中定位播放地址")
        vid, sid, first_n = (int(match.group(i)) for i in (1, 2, 3))
        play_url = urljoin(url, match.group(0))
        first_page = get(play_url)

    config = parse_player_config(first_page)
    vod = config.get("vod_data", {})

    urls = episode_url_map(first_page, play_url, vid, sid)
    detail_url = urljoin(play_url, "/video/%d.html" % vid)
    try:
        detail_page = get(detail_url)
    except Exception:
        detail_page = ""

    update_match = re.search(r"更新至\s*(\d+)\s*集", detail_page)
    if update_match:
        urls.setdefault(int(update_match.group(1)), "")

    total = max(urls) if urls else max(first_n, int(config.get("nid") or 1))
    end = total if limit <= 0 else min(total, start + limit - 1)

    items = []
    for n in range(start, end + 1):
        ep_url = urls.get(n) or urljoin(play_url, "/play/%d-%d-%d.html" % (vid, sid, n))
        ep_page = first_page if n == first_n else get(ep_url)
        ep_cfg = parse_player_config(ep_page)
        addr = ep_cfg.get("url", "")
        if check:
            ok = probe(addr) if addr else False
            print("EP%02d %s %s" % (n, "OK " if ok else "FAIL", addr), file=sys.stderr)
        items.append({"name": "第%d集" % n, "addr": addr})

    rating_match = re.search(r"([\d.]+)\s*分\s*/\s*<a", first_page)
    return {
        "name": vod.get("vod_name", ""),
        "desc": find_description(first_page) or find_description(detail_page),
        "director": vod.get("vod_director", ""),
        "actor": vod.get("vod_actor", ""),
        "class": vod.get("vod_class") or label_value(detail_page, "分类"),
        "area": label_value(detail_page, "地区"),
        "year": label_value(detail_page, "年份"),
        "rating": rating_match.group(1) if rating_match else "",
        "list": items,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="提取影片页面的 m3u8 列表")
    parser.add_argument("url", help="播放页或详情页地址")
    parser.add_argument("-o", "--output", help="输出 JSON 文件，默认以影视名称命名")
    parser.add_argument("--stdout", action="store_true", help="只打印到终端，不写文件")
    parser.add_argument("--start", type=int, default=1, help="起始集数，默认 1")
    parser.add_argument("--max", type=int, default=10, help="最多提取多少集，0 表示全部")
    parser.add_argument("--check", action="store_true", help="逐集探测 m3u8 是否可访问")
    args = parser.parse_args()

    try:
        data = build(args.url, args.start, args.max, args.check)
        text = json.dumps(data, ensure_ascii=False, indent=2)

        if args.output or not args.stdout:
            output = args.output
            if not output:
                title = re.sub(r'[\\/:*?"<>|]', "_", data.get("name") or "").strip()
                output = (title or "result") + ".json"
            with open(output, "w", encoding="utf-8") as fp:
                fp.write(text + "\n")
            print("已写入 %s（%d 集）" % (output, len(data["list"])), file=sys.stderr)
        else:
            print(text)
    except Exception as exc:
        print("提取失败：%s" % exc, file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
