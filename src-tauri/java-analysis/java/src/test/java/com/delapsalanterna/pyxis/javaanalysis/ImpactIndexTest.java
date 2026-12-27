package com.delapsalanterna.pyxis.javaanalysis;

import static org.junit.jupiter.api.Assertions.*;

import org.eclipse.jdt.core.dom.*;
import org.junit.jupiter.api.Test;

class ImpactIndexTest {
  private static CompilationUnit bind(String source) {
    ASTParser parser = ASTParser.newParser(AST.getJLSLatest());
    parser.setCompilerOptions(AnalysisProject.options("17"));
    parser.setEnvironment(null, null, null, true);
    parser.setUnitName("C.java");
    parser.setSource(source.toCharArray());
    parser.setResolveBindings(true);
    var unit = (CompilationUnit) parser.createAST(null);
    var diagnostics = AstFacts.diagnostics(unit);
    assertEquals(0, diagnostics.get("errors").getAsInt(), diagnostics::toString);
    return unit;
  }

  private static void assertCall(
      ImpactIndex index,
      CompilationUnit unit,
      String source,
      String marker,
      String token,
      int count) {
    int start = source.indexOf(marker);
    assertTrue(start >= 0, marker);
    var node = AstFacts.selection(unit, start + 1);
    var binding = assertInstanceOf(IMethodBinding.class, AstFacts.binding(node));
    assertFalse(binding.isRecovered());
    String key = AstFacts.declaration(binding).getKey();
    assertNotNull(index.declaration(key));
    assertEquals(count, index.references(key), marker);
    var expected = new ImpactIndex.Location("C.java", 1, start, start + token.length(), "call");
    var locations = index.references.get(key).get("C.java");
    assertTrue(locations.contains(expected), () -> expected + " missing from " + locations);
  }

  @Test
  void constructorKeywordsFollowQualifiersAndTypeArguments() {
    String source =
        String.join(
            "\r\n",
            "// UTF-16 🪐",
            "class P { <X> P() {} }",
            "class C extends P { C(){ <java.util.List<? super String>>super(); } }",
            "class Outer { class Parent { <A,B> Parent(int n) {} } }",
            "class Inner extends Outer.Parent {",
            "  Inner(Outer host) { host.<java.util.List<? super String>,String> /* super */"
                + " super(1); }",
            "  Inner() { new Outer().<String,java.util.List<? super Long>> /* super */ super(2); }",
            "}",
            "class T {",
            "  <X> T(int n) {}",
            "  T() { <java.util.List<? super String>> /* this */ this(3); }",
            "  static java.util.function.IntFunction<T> f = T::/* new */new;",
            "}");
    var unit = bind(source);
    var index = new ImpactIndex();
    index.index("C.java", 1, unit, source, "17");
    assertAll(
        () -> assertCall(index, unit, source, "super();", "super", 1),
        () -> assertCall(index, unit, source, "super(1)", "super", 2),
        () -> assertCall(index, unit, source, "super(2)", "super", 2),
        () -> assertCall(index, unit, source, "this(3)", "this", 2),
        () -> assertCall(index, unit, source, "new;", "new", 2));
  }

  @Test
  void genericConstructorReferencesKeepOneUseAndAnIncrementalSignature() {
    String source =
        """
        import java.util.List;
        import java.util.function.Supplier;
        class T {
          <X> T() {}
          static final int SIZE = 1;
          static Supplier<T> f = T::<List<? super String>> /* new */ new;
          static Supplier<T> build() { return T::<List<String>>new; }
        }
        class Box<Y> {
          <X> Box() {}
          static Supplier<Box<String>> box = Box<String>::<List<String>>new;
        }
        """;
    var unit = bind(source);
    var index = new ImpactIndex();
    index.index("C.java", 1, unit, source, "17");
    assertCall(index, unit, source, "new;\n", "new", 2);
    assertCall(index, unit, source, "new; }", "new", 2);
    assertCall(index, unit, source, "new;\n}", "new", 1);
    index.changed("C.java", source.replace("return T::<List<String>>new;", "return null;"), "17");
    assertTrue(index.changedSymbols.isEmpty());
    index.changed("C.java", source.replace("SIZE = 1", "SIZE = 2"), "17");
    assertTrue(index.changedSymbols.contains("SIZE"));
  }

  @Test
  void genericMethodReferencesUseTheSelectorAfterTheLastArgument() {
    String source =
        """
        import java.util.function.Supplier;
        class T {
          static <X> T make() { return null; }
          static Supplier<T> f = T::<java.util.List<java.lang.String>> /* make */ make;
          static Supplier<T> g = T::<java.util.List<String>>m\\u0061ke;
        }
        """;
    var unit = bind(source);
    var index = new ImpactIndex();
    index.index("C.java", 1, unit, source, "17");
    assertCall(index, unit, source, "make;", "make", 2);
    assertCall(index, unit, source, "m\\u0061ke;", "m\\u0061ke", 2);
  }
}
