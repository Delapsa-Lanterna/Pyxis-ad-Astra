package com.delapsalanterna.pyxis.javaanalysis;

import com.google.gson.JsonObject;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import java.util.jar.JarFile;
import org.eclipse.jdt.core.*;
import org.eclipse.jdt.core.dom.*;

/** Navigation snapshots stay outside the project's source roots and refactoring index. */
final class BinarySources {
  record Document(
      String file,
      String unitName,
      String text,
      String origin,
      String archive,
      String digest,
      String kind) {}

  final Map<String, Document> documents = new HashMap<>();
  private final Map<String, CompilationUnit> parsed = new LinkedHashMap<>(32, 0.75f, true);
  private final Map<String, Document> attached = new LinkedHashMap<>(32, 0.75f, true);
  private long revision;

  CompilationUnit unit(AnalysisProject project, Document document) {
    if (revision != project.revision) {
      parsed.clear();
      revision = project.revision;
    }
    if (parsed.size() >= 32 && !parsed.containsKey(document.file()))
      parsed.remove(parsed.keySet().iterator().next());
    return parsed.computeIfAbsent(
        document.file(),
        ignored -> {
          ASTParser parser = ASTParser.newParser(AST.getJLSLatest());
          parser.setProject(project.javaProject);
          parser.setWorkingCopyOwner(project.owner);
          parser.setUnitName(document.unitName());
          parser.setSource(document.text().toCharArray());
          parser.setResolveBindings(true);
          parser.setBindingsRecovery(true);
          return (CompilationUnit) parser.createAST(null);
        });
  }

  static JsonObject location(Document document, CompilationUnit unit, String key) {
    var node = unit.findDeclaringNode(key);
    SimpleName name =
        node instanceof MethodDeclaration method
            ? method.getName()
            : node instanceof AbstractTypeDeclaration type
                ? type.getName()
                : node instanceof VariableDeclaration variable
                    ? variable.getName()
                    : node instanceof EnumConstantDeclaration value
                        ? value.getName()
                        : node instanceof AnnotationTypeMemberDeclaration member
                            ? member.getName()
                            : null;
    return name == null
        ? null
        : AstFacts.object("file", document.file(), "version", 1, "range", AstFacts.range(name));
  }

  static IClasspathEntry library(String jar) throws Exception {
    Path path = Path.of(jar).toRealPath();
    Path source = attachment(path);
    return JavaCore.newLibraryEntry(
        org.eclipse.core.runtime.Path.fromOSString(path.toString()),
        source == null ? null : org.eclipse.core.runtime.Path.fromOSString(source.toString()),
        null);
  }

  private static Path attachment(Path path) throws Exception {
    String name = path.getFileName().toString();
    if (!name.toLowerCase(Locale.ROOT).endsWith(".jar")) return null;
    Path source = path.resolveSibling(name.substring(0, name.length() - 4) + "-sources.jar");
    // The game distributes its Java sources beside the API JAR under the same basename.
    if (name.equalsIgnoreCase("starfarer.api.jar") && !Files.isRegularFile(source))
      source = path.resolveSibling("starfarer.api.zip");
    return Files.isRegularFile(source, LinkOption.NOFOLLOW_LINKS)
            && source.toRealPath().getParent().equals(path.getParent())
        ? source
        : null;
  }

  private record Target(Path path, ImpactIndex.Archive archive, String className, String typeKey) {
    String unitName() {
      return className + ".java";
    }

    String prefix() {
      return "jar:" + path.toUri() + "!/" + archive.digest() + "/";
    }
  }

  private static Target target(AnalysisProject project, IBinding binding) {
    if (binding == null || binding.getJavaElement() == null) return null;
    var element = binding.getJavaElement();
    if (!(element.getAncestor(IJavaElement.CLASS_FILE) instanceof IOrdinaryClassFile file))
      return null;
    IType type = file.getType();
    while (type.getDeclaringType() != null) type = type.getDeclaringType();
    Path path = Path.of(file.getPath().toOSString());
    var archive = project.impact.archives.get(path.toString());
    if (archive == null) return null;
    String className = type.getFullyQualifiedName('$').replace('.', '/');
    return new Target(path, archive, className, type.getKey());
  }

  Document attached(AnalysisProject project, IBinding binding) throws Exception {
    var target = target(project, binding);
    if (target == null) return null;
    Path path = target.path(), source = attachment(path);
    if (source == null) return null;
    // Sidecars can appear, disappear or be rebuilt without changing the classpath.
    try (var jar = new JarFile(source.toFile())) {
      var entry = jar.getJarEntry(target.unitName());
      if (entry == null) return null;
      String id = target.prefix() + "sources-" + entry.getCrc() + "/" + target.unitName();
      var document = documents.get(id);
      if (document == null) document = attached.get(id);
      if (document != null && source.toString().equals(document.origin())) return document;
      try (var stream = jar.getInputStream(entry)) {
        document =
            new Document(
                id,
                target.unitName(),
                new String(stream.readAllBytes(), StandardCharsets.UTF_8),
                source.toString(),
                path.toString(),
                target.archive().digest(),
                "attached");
      }
      if (attached.size() >= 32) attached.remove(attached.keySet().iterator().next());
      attached.put(id, document);
      return document;
    }
  }

  JsonObject declaration(AnalysisProject project, IBinding binding) throws Exception {
    var found = target(project, binding);
    if (found == null) return null;
    Path path = found.path();
    String className = found.className(), unitName = found.unitName(), prefix = found.prefix();
    var archive = found.archive();
    var document = attached(project, binding);
    String key = AstFacts.declaration(binding).getKey();
    if (document != null) {
      JsonObject target = location(document, unit(project, document), key);
      if (target != null) {
        documents.put(document.file(), document);
        return target;
      }
    }
    String id = prefix + "classes/" + unitName;
    document = documents.get(id);
    if (document == null) {
      try (var jar = new JarFile(path.toFile(), false, JarFile.OPEN_READ, Runtime.version())) {
        document =
            new Document(
                id,
                unitName,
                ClassDecompiler.source(jar, className, archive),
                path.toString(),
                path.toString(),
                archive.digest(),
                "decompiled");
      }
    }
    documents.put(document.file(), document);
    var ast = unit(project, document);
    var target = location(document, ast, key);
    // Synthetic members can be absent from the Java representation. Open their enclosing type.
    return target != null ? target : location(document, ast, found.typeKey());
  }

  private static boolean attachedCurrent(Document document) throws Exception {
    var path = attachment(Path.of(document.archive()));
    if (path == null || !path.toString().equals(document.origin())) return false;
    try (var jar = new JarFile(path.toFile())) {
      var entry = jar.getJarEntry(document.unitName());
      return entry != null
          && document.file().endsWith("/sources-" + entry.getCrc() + "/" + document.unitName());
    }
  }

  void configure(Map<String, ImpactIndex.Archive> archives) throws Exception {
    attached.clear();
    var iterator = documents.values().iterator();
    while (iterator.hasNext()) {
      var document = iterator.next();
      var archive = archives.get(document.archive());
      if (archive == null
          || !archive.digest().equals(document.digest())
          || document.kind().equals("attached") && !attachedCurrent(document)) iterator.remove();
    }
    parsed.clear();
  }
}
