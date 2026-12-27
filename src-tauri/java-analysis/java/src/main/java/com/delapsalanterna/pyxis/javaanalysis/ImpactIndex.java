package com.delapsalanterna.pyxis.javaanalysis;

import com.google.gson.JsonObject;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.*;
import java.util.jar.JarFile;
import org.eclipse.jdt.core.ToolFactory;
import org.eclipse.jdt.core.compiler.ITerminalSymbols;
import org.eclipse.jdt.core.compiler.InvalidInputException;
import org.eclipse.jdt.core.dom.*;

/**
 * Tracks source lookup dependencies, including unresolved names that newly added types can satisfy.
 */
final class ImpactIndex {
  record Shape(String signature, Set<String> declarations) {}

  record Facts(Shape shape, Set<String> uses, Set<String> keys) {}

  record Archive(String digest, Map<String, String> classes) {}

  record Location(String file, long version, int start, int end, String role) {
    boolean declaration() {
      return "declaration".equals(role);
    }

    JsonObject json() {
      return AstFacts.object(
          "file",
          file,
          "version",
          version,
          "range",
          AstFacts.object("start", start, "end", end),
          "declaration",
          declaration());
    }
  }

  private static Location named(String file, long version, SimpleName name, String role) {
    if (name == null || name.getStartPosition() < 0 || name.getLength() == 0) return null;
    return new Location(
        file, version, name.getStartPosition(), name.getStartPosition() + name.getLength(), role);
  }

  static Location location(
      String file, long version, ASTNode node, IBinding binding, String source, String language) {
    String selector;
    List<?> arguments;
    ASTNode prefix = null;
    if (node instanceof SimpleName name) {
      if (!(binding instanceof IMethodBinding method)
          || !(node.getParent() instanceof MethodReference reference)
          || reference.typeArguments().isEmpty())
        return named(file, version, name, AstFacts.isDeclaration(name) ? "declaration" : null);

      // JDT can place the selector inside a nested type argument. Its synthetic <init>
      // name is not a second reference to the constructor.
      if (method.isConstructor()) return null;
      selector = name.getIdentifier();
      arguments = reference.typeArguments();
      node = reference;
    } else if (binding instanceof IMethodBinding method
        && method.isConstructor()
        && !method.isRecovered()) {
      // A creation has both a type reference and a distinct, overload-specific constructor use.
      if (node instanceof ClassInstanceCreation creation)
        return named(file, version, AstFacts.constructorName(creation), "call");
      if (node instanceof EnumConstantDeclaration constant)
        return named(file, version, constant.getName(), "call");
      if (node instanceof ConstructorInvocation call) {
        selector = "this";
        arguments = call.typeArguments();
      } else if (node instanceof SuperConstructorInvocation inherited) {
        selector = "super";
        prefix = inherited.getExpression();
        arguments = inherited.typeArguments();
      } else if (node instanceof MethodReference reference) {
        selector = "new";
        if (reference instanceof CreationReference creation) prefix = creation.getType();
        arguments = reference.typeArguments();
      } else return null;
    } else return null;

    // A wildcard bound in an explicit type argument can contain its own "super".
    if (!arguments.isEmpty()) prefix = (ASTNode) arguments.get(arguments.size() - 1);
    int start =
        prefix == null ? node.getStartPosition() : prefix.getStartPosition() + prefix.getLength();
    int end = node.getStartPosition() + node.getLength();
    if (start < 0 || start >= end || end > source.length()) return null;
    var scanner = ToolFactory.createScanner(false, false, false, language, language);
    scanner.setSource(source.substring(start, end).toCharArray());
    try {
      while (scanner.getNextToken() != ITerminalSymbols.TokenNameEOF)
        if (selector.equals(new String(scanner.getCurrentTokenSource())))
          return new Location(
              file,
              version,
              start + scanner.getCurrentTokenStartPosition(),
              start + scanner.getCurrentTokenEndPosition() + 1,
              "call");
    } catch (InvalidInputException incomplete) {
      // An unfinished selector cannot provide a reliable reference range.
      return null;
    }
    return null;
  }

  final Map<String, Facts> files = new LinkedHashMap<>();
  final Set<String> dirty = new LinkedHashSet<>();
  final Set<String> changedSymbols = new HashSet<>();
  final Map<String, Map<String, List<Location>>> references = new HashMap<>();
  final Map<String, Archive> archives = new HashMap<>();
  Map<String, String> externalTypes = new LinkedHashMap<>();
  String fallback = "initial_analysis";
  String lastFallback;
  int reparsedFiles;
  int invalidatedFiles;
  int indexBuilds;
  double analysisMilliseconds;

  static CompilationUnit syntax(String source, String language) {
    ASTParser parser = ASTParser.newParser(AST.getJLSLatest());
    parser.setSource(source.toCharArray());
    parser.setCompilerOptions(AnalysisProject.options(language));
    parser.setStatementsRecovery(true);
    return (CompilationUnit) parser.createAST(null);
  }

  static Shape shape(CompilationUnit unit) {
    // Read structure directly. Cloning a generic constructor reference can reject JDT's
    // synthetic <init> identifier, even for a fully resolved and valid compilation unit.
    StringBuilder signature = new StringBuilder();
    Set<String> names = new HashSet<>();
    unit.accept(
        new ASTVisitor() {
          @Override
          public void preVisit(ASTNode node) {
            signature.append('(').append(node.getNodeType());
            if (node.getParent() != null)
              signature.append(':').append(node.getLocationInParent().getId());
            for (Object property : node.structuralPropertiesForType()) {
              if (property instanceof SimplePropertyDescriptor scalar) {
                String value = String.valueOf(node.getStructuralProperty(scalar));
                signature.append('/').append(value.length()).append(':').append(value);
              }
            }
          }

          @Override
          public void postVisit(ASTNode node) {
            signature.append(')');
          }

          @Override
          public boolean visit(Block block) {
            // Keep field initializers: a changed compile-time constant invalidates consumers.
            return !(block.getParent() instanceof MethodDeclaration
                || block.getParent() instanceof Initializer);
          }

          @Override
          public boolean visit(SimpleName name) {
            if (AstFacts.isDeclaration(name)) names.add(name.getIdentifier());
            return true;
          }
        });
    return new Shape(signature.toString(), names);
  }

  void changed(String file, String source, String language) {
    dirty.add(file);
    Facts previous = files.get(file);
    Shape next = source == null ? null : shape(syntax(source, language));
    if (previous == null || next == null || !previous.shape.signature.equals(next.signature)) {
      if (previous != null) changedSymbols.addAll(previous.shape.declarations);
      if (next != null) changedSymbols.addAll(next.declarations);
    }
  }

  Set<String> affected(Set<String> current) {
    if (fallback != null) return new LinkedHashSet<>(current);
    Set<String> result = new LinkedHashSet<>(dirty);
    Set<String> symbols = new HashSet<>(changedSymbols);
    boolean progress;
    do {
      progress = false;
      for (var entry : files.entrySet())
        if (!result.contains(entry.getKey())
            && !Collections.disjoint(entry.getValue().uses, symbols)) {
          result.add(entry.getKey());
          symbols.addAll(entry.getValue().shape.declarations);
          progress = true;
        }
    } while (progress);
    return result;
  }

  void remove(String file) {
    Facts previous = files.remove(file);
    if (previous == null) return;
    for (String key : previous.keys) {
      Map<String, List<Location>> locations = references.get(key);
      locations.remove(file);
      if (locations.isEmpty()) references.remove(key);
    }
  }

  void index(String file, long version, CompilationUnit unit, String source, String language) {
    remove(file);
    Set<String> uses = new HashSet<>();
    Set<String> keys = new HashSet<>();
    unit.accept(
        new ASTVisitor() {
          void type(ITypeBinding type) {
            if (type == null) return;
            uses.add(type.getName());
            uses.add(type.getErasure().getName());
            uses.add(type.getQualifiedName());
            for (ITypeBinding argument : type.getTypeArguments()) {
              uses.add(argument.getName());
              uses.add(argument.getQualifiedName());
            }
          }

          @Override
          public void preVisit(ASTNode node) {
            IBinding binding = AstFacts.binding(node);
            if (binding instanceof IMethodBinding method) {
              type(method.getDeclaringClass());
              type(method.getReturnType());
              for (ITypeBinding parameter : method.getParameterTypes()) type(parameter);
            } else if (binding instanceof IVariableBinding variable) {
              type(variable.getDeclaringClass());
              type(variable.getType());
            } else if (binding instanceof ITypeBinding bound) type(bound);
            if (node instanceof Expression expression) type(expression.resolveTypeBinding());
            if (node instanceof SimpleName name) uses.add(name.getIdentifier());
            if (binding != null) {
              Location found = location(file, version, node, binding, source, language);
              if (found == null) return;
              String key = AstFacts.declaration(binding).getKey();
              if (key != null) {
                keys.add(key);
                references
                    .computeIfAbsent(key, ignored -> new TreeMap<>())
                    .computeIfAbsent(file, ignored -> new ArrayList<>())
                    .add(found);
              }
            }
          }
        });
    files.put(file, new Facts(shape(unit), uses, keys));
  }

  JsonObject declaration(String key) {
    var index = references.get(key);
    if (index != null)
      for (var file : index.values())
        for (var location : file) if (location.declaration()) return location.json();
    return null;
  }

  int references(String key) {
    var index = references.get(key);
    int total = 0;
    if (index != null)
      for (var file : index.values())
        for (var location : file) if (!location.declaration()) total++;
    return total;
  }

  List<JsonObject> locations(String key) {
    Map<String, List<Location>> found = references.get(key);
    return found == null
        ? List.of()
        : found.values().stream().flatMap(List::stream).map(Location::json).toList();
  }

  static String digest(InputStream input) throws Exception {
    MessageDigest hash = MessageDigest.getInstance("SHA-256");
    byte[] bytes = new byte[65536];
    for (int count; (count = input.read(bytes)) != -1; ) hash.update(bytes, 0, count);
    return HexFormat.of().formatHex(hash.digest());
  }

  void classpath(List<String> paths) throws Exception {
    Map<String, String> next = new LinkedHashMap<>();
    try {
      for (String raw : paths) {
        String path = Path.of(raw).toRealPath().toString();
        String hash;
        try (InputStream input = Files.newInputStream(Path.of(path))) {
          hash = digest(input);
        }
        Archive archive = archives.get(path);
        if (archive == null || !archive.digest.equals(hash)) {
          Map<String, String> classes = new LinkedHashMap<>();
          try (JarFile jar =
              new JarFile(Path.of(path).toFile(), false, JarFile.OPEN_READ, Runtime.version())) {
            for (var entry :
                jar.versionedStream()
                    .filter(
                        entry ->
                            entry.getName().endsWith(".class")
                                && !entry.getName().startsWith("META-INF/"))
                    .toList())
              try (InputStream input = jar.getInputStream(entry)) {
                classes.put(
                    entry.getName().substring(0, entry.getName().length() - 6).replace('/', '.'),
                    digest(input));
              }
          }
          archive = new Archive(hash, classes);
          archives.put(path, archive);
        }
        archive.classes.forEach(next::putIfAbsent);
      }
      Set<String> names = new HashSet<>(externalTypes.keySet());
      names.addAll(next.keySet());
      for (String name : names)
        if (!Objects.equals(externalTypes.get(name), next.get(name))) {
          changedSymbols.add(name.replace('$', '.'));
          changedSymbols.addAll(List.of(name.substring(name.lastIndexOf('.') + 1).split("\\$")));
        }
      externalTypes = next;
      archives
          .keySet()
          .removeIf(
              path ->
                  !paths.stream()
                      .anyMatch(
                          raw -> Path.of(raw).toAbsolutePath().normalize().equals(Path.of(path))));
    } catch (java.util.zip.ZipException error) {
      fallback = "classpath_change_unknown";
    }
  }

  void completed(int count, int invalidated, long started) {
    reparsedFiles = count;
    invalidatedFiles = invalidated;
    lastFallback = fallback;
    if (count > 0 || !dirty.isEmpty()) indexBuilds++;
    analysisMilliseconds = (System.nanoTime() - started) / 1_000_000.0;
    dirty.clear();
    changedSymbols.clear();
    fallback = null;
  }

  JsonObject statistics(JsonObject result) {
    result.addProperty("analysisMilliseconds", analysisMilliseconds);
    result.addProperty("reparsedFiles", reparsedFiles);
    result.addProperty("invalidatedFiles", invalidatedFiles);
    result.addProperty("incremental", lastFallback == null);
    result.add("fullFallbackReason", AstFacts.object("value", lastFallback).get("value"));
    return result;
  }
}
