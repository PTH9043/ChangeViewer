"""데모·테스트용 샘플 저장소를 만든다(Python, TypeScript/JavaScript, C++, Go/Java/Rust).

    python tools/make_demo_repos.py <출력 폴더> [--ai-log <폴더>]

- 저장소마다 커밋 몇 개와 커밋하지 않은 변경(지금 작업)을 남긴다.
- --ai-log를 주면 그 폴더에 Claude Code 형식의 **데모용** 편집 기록(JSONL)을 하나 쓰고, 기록대로 파일을 고친다.
  ChangeViewer 설정의 ai_logs.claude에 이 폴더를 넣으면 'AI가 고친 부분' 표시를 시험할 수 있다.
  실제 AI 세션이 아니라 형식만 같은 재현용 기록이다.
"""
import argparse
import datetime as dt
import difflib
import json
import os
import shutil
import subprocess
import sys
import uuid

AUTHOR = ["-c", "user.name=ChangeViewer Demo", "-c", "user.email=demo@example.invalid", "-c", "commit.gpgsign=false",
          "-c", "core.autocrlf=false"]


def git(repo, *args, when=None):
    env = dict(os.environ)
    if when:
        stamp = when.strftime("%Y-%m-%dT%H:%M:%S%z")
        env["GIT_AUTHOR_DATE"] = env["GIT_COMMITTER_DATE"] = stamp
    subprocess.run(["git", *AUTHOR, *args], cwd=repo, check=True, env=env, stdout=subprocess.DEVNULL)


def write(repo, rel, text):
    path = os.path.join(repo, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text.lstrip("\n"))


def commit(repo, message, when):
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", message, when=when)


def init(repo):
    if os.path.exists(repo):
        shutil.rmtree(repo)
    os.makedirs(repo)
    git(repo, "init", "-q", "-b", "main")


NOW = dt.datetime.now().astimezone()


def ago(hours):
    return NOW - dt.timedelta(hours=hours)


def python_repo(base):
    repo = os.path.join(base, "demo-python-shop")
    init(repo)
    write(repo, "README.md", "# demo-python-shop\n\nChangeViewer 데모용 작은 Python 저장소.\n")
    write(repo, "shop/__init__.py", "")
    write(repo, "shop/models.py", '''
class Product:
    """판매 상품."""

    def __init__(self, sku: str, name: str, price: int):
        self.sku = sku
        self.name = name
        self.price = price

    def label(self) -> str:
        return f"{self.name} ({self.price}원)"


class DigitalProduct(Product):
    def __init__(self, sku: str, name: str, price: int, url: str):
        super().__init__(sku, name, price)
        self.url = url
''')
    write(repo, "shop/pricing.py", '''
class PricingRule:
    def apply(self, total: int) -> int:
        return total


class BulkDiscount(PricingRule):
    def __init__(self, threshold: int, percent: int):
        self.threshold = threshold
        self.percent = percent

    def apply(self, total: int) -> int:
        if total >= self.threshold:
            return total * (100 - self.percent) // 100
        return total
''')
    write(repo, "shop/cart.py", '''
from shop.models import Product
from shop.pricing import PricingRule


class Cart:
    def __init__(self):
        self.items = []
        self.rule = PricingRule()

    def add(self, product: Product, qty: int = 1) -> None:
        self.items.append((product, qty))

    def total(self) -> int:
        raw = sum(p.price * q for p, q in self.items)
        return self.rule.apply(raw)
''')
    write(repo, "tests/test_cart.py", '''
import unittest

from shop.cart import Cart
from shop.models import Product


class CartTest(unittest.TestCase):
    def test_total(self):
        cart = Cart()
        cart.add(Product("A1", "펜", 1000), 3)
        self.assertEqual(cart.total(), 3000)


if __name__ == "__main__":
    unittest.main()
''')
    commit(repo, "상품·장바구니 기본 모델", ago(30))
    with open(os.path.join(repo, "shop/models.py"), "a", encoding="utf-8", newline="\n") as f:
        f.write('''

class Bundle(Product):
    def __init__(self, sku: str, name: str, parts: list):
        super().__init__(sku, name, sum(p.price for p in parts))
        self.parts = parts
''')
    commit(repo, "묶음 상품(Bundle) 추가", ago(20))
    # 지금 작업(커밋 안 함): 장바구니에 쿠폰과 대량 할인 적용
    write(repo, "shop/cart.py", '''
from shop.models import Product
from shop.pricing import BulkDiscount, PricingRule


class Coupon:
    def __init__(self, code: str, amount: int):
        self.code = code
        self.amount = amount


class Cart:
    def __init__(self, rule: PricingRule = None):
        self.items = []
        self.rule = rule or BulkDiscount(50000, 10)
        self.coupon = None

    def add(self, product: Product, qty: int = 1) -> None:
        if qty <= 0:
            raise ValueError("수량은 1 이상이어야 합니다")
        self.items.append((product, qty))

    def use(self, coupon: Coupon) -> None:
        self.coupon = coupon

    def total(self) -> int:
        raw = sum(p.price * q for p, q in self.items)
        discounted = self.rule.apply(raw)
        if self.coupon:
            discounted = max(0, discounted - self.coupon.amount)
        return discounted
''')
    return repo


def js_repo(base):
    repo = os.path.join(base, "demo-js-web")
    init(repo)
    write(repo, "package.json", json.dumps({"name": "demo-js-web", "version": "1.0.0", "private": True,
                                            "scripts": {"test": "node test/run.js"}}, indent=2) + "\n")
    write(repo, "src/shapes.ts", '''
export interface Shape {
  area(): number;
  name: string;
}

export abstract class BaseShape implements Shape {
  constructor(public name: string) {}
  abstract area(): number;
}

export class Circle extends BaseShape {
  private radius: number;
  constructor(radius: number) {
    super("circle");
    this.radius = radius;
  }
  area(): number {
    return Math.PI * this.radius * this.radius;
  }
}
''')
    write(repo, "src/renderer.js", '''
class Canvas {
  constructor(width, height) {
    this.width = width;
    this.height = height;
  }
}

class Renderer {
  constructor() {
    this.canvas = new Canvas(800, 600);
    this.frames = 0;
  }

  draw(shape) {
    this.frames += 1;
    return `${shape.name}: ${shape.area().toFixed(2)}`;
  }
}

module.exports = { Canvas, Renderer };
''')
    write(repo, "test/run.js", '''
const { Renderer } = require("../src/renderer.js");
const r = new Renderer();
const out = r.draw({ name: "unit", area: () => 1 });
if (out !== "unit: 1.00") { console.error("unexpected", out); process.exit(1); }
console.log("ok");
''')
    commit(repo, "도형과 렌더러 초기 구현", ago(26))
    write(repo, "src/shapes.ts", open(os.path.join(repo, "src/shapes.ts"), encoding="utf-8").read() + '''
export class Square extends BaseShape {
  constructor(private side: number) {
    super("square");
  }
  area(): number {
    return this.side * this.side;
  }
}
''')
    commit(repo, "정사각형 추가", ago(8))
    # 지금 작업: Rectangle 추가와 Circle 둘레 계산
    text = open(os.path.join(repo, "src/shapes.ts"), encoding="utf-8").read()
    text = text.replace('''  area(): number {
    return Math.PI * this.radius * this.radius;
  }
}''', '''  area(): number {
    return Math.PI * this.radius ** 2;
  }
  perimeter(): number {
    return 2 * Math.PI * this.radius;
  }
}''')
    text += '''
export class Rectangle extends BaseShape {
  constructor(private width: number, private height: number) {
    super("rectangle");
  }
  area(): number {
    return this.width * this.height;
  }
}
'''
    write(repo, "src/shapes.ts", text)
    return repo


def cpp_repo(base):
    repo = os.path.join(base, "demo-cpp-native")
    init(repo)
    write(repo, "CMakeLists.txt", '''
cmake_minimum_required(VERSION 3.16)
project(demo_native CXX)
set(CMAKE_CXX_STANDARD 20)
add_executable(demo src/main.cpp src/Engine.cpp)
''')
    write(repo, "src/System.h", '''
#pragma once
class System {
public:
    virtual ~System() = default;
    virtual void Tick(double dt) = 0;
};
''')
    write(repo, "src/Renderer.h", '''
#pragma once
#include "System.h"
class Renderer : public System {
public:
    void Tick(double dt) override { frames_ += 1; }
private:
    int frames_ = 0;
};
''')
    write(repo, "src/Engine.h", '''
#pragma once
#include "Renderer.h"
class Engine {
public:
    void Run(int steps);
private:
    Renderer renderer_;
};
''')
    write(repo, "src/Engine.cpp", '''
#include "Engine.h"
void Engine::Run(int steps) {
    for (int i = 0; i < steps; ++i) {
        renderer_.Tick(1.0 / 60.0);
    }
}
''')
    write(repo, "src/main.cpp", '''
#include "Engine.h"
int main() {
    Engine engine;
    engine.Run(3);
    return 0;
}
''')
    commit(repo, "엔진 루프와 렌더러", ago(12))
    write(repo, "src/Physics.h", '''
#pragma once
#include "System.h"
class Physics : public System {
public:
    void Tick(double dt) override { time_ += dt; }
private:
    double time_ = 0.0;
};
''')
    text = open(os.path.join(repo, "src/Engine.h"), encoding="utf-8").read()
    text = text.replace('#include "Renderer.h"\n', '#include "Renderer.h"\n#include "Physics.h"\n')
    text = text.replace("    Renderer renderer_;\n", "    Renderer renderer_;\n    Physics physics_;\n")
    write(repo, "src/Engine.h", text)
    text = open(os.path.join(repo, "src/Engine.cpp"), encoding="utf-8").read()
    text = text.replace("        renderer_.Tick(1.0 / 60.0);\n", "        physics_.Tick(1.0 / 60.0);\n        renderer_.Tick(1.0 / 60.0);\n")
    write(repo, "src/Engine.cpp", text)
    return repo


def polyglot_repo(base):
    repo = os.path.join(base, "demo-polyglot")
    init(repo)
    write(repo, "go/server.go", '''
package server

type Store struct{ items map[string]string }

type Server struct {
	Logger
	store *Store
}

type Logger interface{ Log(msg string) }

func (s *Server) Get(key string) string { return s.store.items[key] }
''')
    write(repo, "java/Account.java", '''
class Ledger {}
interface Auditable { void audit(); }
class Entity {}
class Account extends Entity implements Auditable {
  private Ledger ledger;
  public void audit() {}
}
''')
    write(repo, "rust/engine.rs", '''
struct Config { fps: u32 }
trait Run { fn run(&self); }
struct Engine { cfg: Config }
impl Run for Engine { fn run(&self) {} }
''')
    write(repo, "csharp/Player.cs", '''
namespace Game {
  class Inventory {}
  class Entity {}
  class Player : Entity { private Inventory inventory; }
}
''')
    commit(repo, "여러 언어 샘플", ago(5))
    with open(os.path.join(repo, "go/server.go"), "a", encoding="utf-8", newline="\n") as f:
        f.write("\nfunc (s *Server) Put(key, value string) { s.store.items[key] = value }\n")
    return repo


def ai_fixture(repo, rel, old, new, prompt, log_dir, minutes_ago=15):
    """Claude Code 편집 결과(Edit) 형식의 데모 기록을 쓰고, 기록대로 파일을 고친다."""
    path = os.path.join(repo, rel)
    original = open(path, encoding="utf-8").read()
    if old not in original:
        raise SystemExit(f"{rel}에 바꿀 문자열이 없습니다")
    updated = original.replace(old, new, 1)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(updated)
    a, b = original.splitlines(), updated.splitlines()
    patch = []
    for group in difflib.SequenceMatcher(None, a, b).get_grouped_opcodes(3):
        i1, i2, j1, j2 = group[0][1], group[-1][2], group[0][3], group[-1][4]
        lines = []
        for tag, x1, x2, y1, y2 in group:
            if tag == "equal":
                lines += [" " + s for s in a[x1:x2]]
            else:
                lines += ["-" + s for s in a[x1:x2]] + ["+" + s for s in b[y1:y2]]
        patch.append({"oldStart": i1 + 1, "oldLines": i2 - i1, "newStart": j1 + 1, "newLines": j2 - j1, "lines": lines})
    session, prompt_id, tool_id = str(uuid.uuid4()), str(uuid.uuid4()), "toolu_demo_" + uuid.uuid4().hex[:12]
    when = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=minutes_ago))
    stamp = lambda t: t.strftime("%Y-%m-%dT%H:%M:%S.000Z")
    abs_path = os.path.abspath(path)
    records = [
        {"type": "user", "sessionId": session, "cwd": os.path.abspath(repo), "promptId": prompt_id,
         "uuid": str(uuid.uuid4()), "timestamp": stamp(when), "message": {"role": "user", "content": prompt}},
        {"type": "user", "sessionId": session, "cwd": os.path.abspath(repo), "promptId": prompt_id,
         "uuid": str(uuid.uuid4()), "timestamp": stamp(when + dt.timedelta(seconds=20)),
         "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": tool_id,
                                                  "content": "The file has been updated."}]},
         "toolUseResult": {"filePath": abs_path, "oldString": old, "newString": new, "originalFile": original,
                           "structuredPatch": patch, "userModified": False, "replaceAll": False}},
    ]
    folder = os.path.join(log_dir, "demo-" + os.path.basename(repo))
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, session + ".jsonl"), "w", encoding="utf-8", newline="\n") as f:
        for r in records:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--ai-log", default=None, help="데모용 Claude 형식 기록을 쓸 폴더")
    args = ap.parse_args()
    base = os.path.abspath(args.out)
    os.makedirs(base, exist_ok=True)
    py, js, cpp, poly = python_repo(base), js_repo(base), cpp_repo(base), polyglot_repo(base)
    if args.ai_log:
        if os.path.isdir(args.ai_log):
            shutil.rmtree(args.ai_log)
        ai_fixture(js, "src/renderer.js", "  draw(shape) {\n    this.frames += 1;\n",
                   "  get fps() {\n    return this.frames / Math.max(1, this.elapsed);\n  }\n\n"
                   "  draw(shape) {\n    this.frames += 1;\n", "[데모] Renderer에 fps 게터를 추가해 줘", args.ai_log, 15)
        ai_fixture(py, "shop/pricing.py", "class BulkDiscount(PricingRule):\n",
                   "class FreeShipping(PricingRule):\n    def apply(self, total: int) -> int:\n        return total\n\n\n"
                   "class BulkDiscount(PricingRule):\n", "[데모] 무료 배송 규칙 클래스를 추가해 줘", args.ai_log, 25)
    for repo in (py, js, cpp, poly):
        print(repo)


if __name__ == "__main__":
    sys.exit(main())
