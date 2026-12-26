package com.delapsalanterna.pyxis.javaanalysis;

import com.google.gson.*;
import java.nio.file.Path;
import java.util.*;
import java.util.jar.JarFile;
import java.util.stream.Collectors;
import org.eclipse.jdt.core.*;
import org.eclipse.jdt.core.dom.*;
import org.eclipse.jdt.core.util.IClassFileReader;

/** Type lookup uses the current project, including before the first Java tab is opened. */
final class JavaBrowse {
  private static final String API = "com.fs.starfarer.api.";
  private static final int PAGE = 80;
  private List<Protocol.ApiEntry> types, methods, packages;

  void invalidate() {
    types = null;
    packages = null;
    methods = null;
  }

  JsonObject query(AnalysisProject project, Protocol.Request request) throws Exception {
    if (request.revision() != project.revision)
      throw new Protocol.Failure("engine.stale_project", "Project revision is stale", null, null);
    var result =
        AstFacts.object("purpose", request.purpose(), "revision", project.revision, "total", 0);
    String name = request.name(), query = request.query();
    int offset = request.offset();
    if (offset < 0)
      throw new Protocol.Failure("engine.invalid_offset", "Invalid result offset", null, offset);
    if ("template".equals(request.purpose())) return GameTemplates.query(project, request, result);
    if (Set.of("apiTypes", "apiMethods", "apiPackages").contains(request.purpose())) {
      if (types == null) index(project);
      var list =
          switch (request.purpose()) {
            case "apiPackages" -> packages;
            case "apiTypes" -> types;
            default -> methods;
          };
      String[] parts = query.strip().toLowerCase(Locale.ROOT).split("\\s+");
      List<Protocol.ApiEntry> found = new ArrayList<>();
      int matched = 0;
      for (var entry : list) {
        if (!name.isEmpty() && !entry.typeName().startsWith(name)) continue;
        if (!parts[0].isEmpty()) {
          String text = (entry.typeName() + " " + entry.signature()).toLowerCase(Locale.ROOT);
          boolean accepted = true;
          for (String part : parts)
            if (!text.contains(part)) {
              accepted = false;
              break;
            }
          if (!accepted) continue;
        }
        if (matched++ >= offset && found.size() < PAGE) found.add(entry);
      }
      result.addProperty("total", matched);
      result.add("entries", Protocol.JSON.toJsonTree(found));
      return result;
    }
    if (!Set.of("type", "member", "members").contains(request.purpose()))
      throw new IllegalArgumentException("Unknown Java browse purpose");
    var type = resolve(project, name);
    if (type == null) return result;
    String origin = origin(project, type);
    var entry = typeRow(type, origin);
    if (request.purpose().equals("members")) {
      var members = new ArrayList<Protocol.ApiEntry>();
      for (var field : type.getDeclaredFields())
        if (!field.isSynthetic() && Modifier.isPublic(field.getModifiers())) {
          String label = field.getName();
          members.add(
              new Protocol.ApiEntry(
                  entry.typeName(),
                  "field",
                  label,
                  SourceGeneration.typeName(field.getType()) + " " + label,
                  label,
                  origin));
        }
      for (var method : type.getDeclaredMethods())
        if (!method.isSynthetic()
            && Modifier.isPublic(method.getModifiers())
            && !method.isConstructor()) {
          String signature =
              SourceGeneration.typeName(method.getReturnType())
                  + " "
                  + method.getName()
                  + "("
                  + Arrays.stream(method.getParameterTypes())
                      .map(SourceGeneration::typeName)
                      .collect(Collectors.joining(", "))
                  + ")";
          members.add(
              new Protocol.ApiEntry(
                  entry.typeName(),
                  "method",
                  method.getName(),
                  signature,
                  methodKey(method),
                  origin));
        }
      members.sort(
          Comparator.comparing(Protocol.ApiEntry::name)
              .thenComparing(Protocol.ApiEntry::signature));
      result.addProperty("total", members.size());
      result.add(
          "entries", Protocol.JSON.toJsonTree(members.stream().skip(offset).limit(PAGE).toList()));
      return result;
    }
    IBinding binding = type;
    if (request.purpose().equals("member")) {
      binding = member(type, query);
      if (binding == null) return result;
    }
    result.addProperty("total", 1);
    result.add("entries", Protocol.JSON.toJsonTree(List.of(entry)));
    var parents = new ArrayList<String>();
    if (type.getSuperclass() != null)
      parents.add(type.getSuperclass().getErasure().getQualifiedName());
    for (var parent : type.getInterfaces()) parents.add(parent.getErasure().getQualifiedName());
    result.add("parents", Protocol.JSON.toJsonTree(parents));
    String key = AstFacts.declaration(binding).getKey();
    var declaration = project.impact.declaration(key);
    if (declaration == null) declaration = project.binaries.declaration(project, binding);
    if (declaration != null) result.add("declaration", declaration);
    new EditorRelations(project, "hover").populate(result, null, null, null, binding, key);
    new EditorRelations(project, "references").populate(result, null, null, null, binding, key);
    return result;
  }

  static ITypeBinding resolve(AnalysisProject project, String name) throws Exception {
    if (name == null
        || name.isBlank()
        || Arrays.stream(name.split("\\.", -1))
            .anyMatch(part -> !SourceChecks.identifier(project, part))) return null;
    project.analyze();
    String normalized = name.replace('$', '.');
    // A draft can declare a top-level class in a differently named source or a secondary type.
    for (var ast : project.asts.values())
      for (Object raw : ast.types()) {
        var top = ((AbstractTypeDeclaration) raw).resolveBinding();
        if (top == null) continue;
        if (top.getQualifiedName().equals(normalized) || top.getQualifiedName().equals(name))
          return top;
        if (normalized.startsWith(top.getQualifiedName() + ".")) {
          var found = nested(top, normalized);
          if (found != null) return found;
        }
      }
    IType type = project.javaProject.findType(normalized, project.owner);
    if (type == null) return null;
    var parser = ASTParser.newParser(AST.getJLSLatest());
    parser.setProject(project.javaProject);
    parser.setWorkingCopyOwner(project.owner);
    IBinding[] bindings = parser.createBindings(new IJavaElement[] {type}, null);
    return bindings[0] instanceof ITypeBinding binding && !binding.isRecovered() ? binding : null;
  }

  private static ITypeBinding nested(ITypeBinding type, String name) {
    for (var child : type.getDeclaredTypes()) {
      if (child.getQualifiedName().equals(name)) return child;
      if (name.startsWith(child.getQualifiedName() + ".")) return nested(child, name);
    }
    return null;
  }

  private static String origin(AnalysisProject project, ITypeBinding type) {
    var location = project.impact.declaration(type.getTypeDeclaration().getKey());
    if (location != null) return location.get("file").getAsString();
    return type.getJavaElement().getPath().toOSString();
  }

  static Protocol.ApiEntry typeRow(ITypeBinding type, String origin) {
    String name = type.getQualifiedName();
    return new Protocol.ApiEntry(
        name,
        type.isAnnotation()
            ? "annotation"
            : type.isEnum()
                ? "enum"
                : type.isInterface() ? "interface" : type.isRecord() ? "record" : "class",
        type.getName(),
        name,
        name,
        origin);
  }

  private static String methodKey(IMethodBinding method) {
    return method.getName() + "(" + String.join(",", SourceChecks.parameters(method)) + ")";
  }

  private static IBinding member(ITypeBinding type, String key) {
    for (var method : type.getDeclaredMethods())
      if (!method.isSynthetic() && methodKey(method).equals(key)) return method;
    for (var field : type.getDeclaredFields()) if (field.getName().equals(key)) return field;
    return null;
  }

  private void index(AnalysisProject project) throws Exception {
    List<Protocol.ApiEntry> classes = new ArrayList<>(), members = new ArrayList<>();
    Set<String> visited = new HashSet<>();
    Map<String, Protocol.ApiEntry> directory = new TreeMap<>();
    for (var library : project.javaProject.getRawClasspath()) {
      String origin = library.getPath().toOSString();
      var archive = project.impact.archives.get(origin);
      if (archive == null
          || archive.classes().keySet().stream().noneMatch(name -> name.startsWith(API))) continue;
      try (var jar =
          new JarFile(Path.of(origin).toFile(), false, JarFile.OPEN_READ, Runtime.version())) {
        for (String name : archive.classes().keySet()) {
          if (!name.startsWith(API) || !visited.add(name) || name.contains("package-info"))
            continue;
          var entry = jar.getJarEntry(name.replace('.', '/') + ".class");
          if (entry == null)
            throw new Protocol.Failure(
                "engine.stale_project", "Classpath changed during API indexing", origin, null);
          try (var stream = jar.getInputStream(entry)) {
            var data =
                ToolFactory.createDefaultClassFileReader(
                    stream, IClassFileReader.CONSTANT_POOL | IClassFileReader.METHOD_INFOS);
            if (data == null)
              throw new Protocol.Failure(
                  "engine.invalid_class", "Cannot read class " + name, origin, null);
            int flags = data.getAccessFlags();
            if (!Flags.isPublic(flags) || Flags.isSynthetic(flags)) continue;
            String folder = name.substring(0, name.lastIndexOf('.'));
            directory.computeIfAbsent(
                folder,
                path ->
                    new Protocol.ApiEntry(
                        path,
                        "package",
                        path.substring(path.lastIndexOf('.') + 1),
                        path,
                        path,
                        origin));
            String type = name.replace('$', '.');
            String kind =
                Flags.isAnnotation(flags)
                    ? "annotation"
                    : Flags.isEnum(flags)
                        ? "enum"
                        : Flags.isInterface(flags) ? "interface" : "class";
            classes.add(
                new Protocol.ApiEntry(
                    type, kind, type.substring(type.lastIndexOf('.') + 1), type, type, origin));
            for (var method : data.getMethodInfos()) {
              if (!Flags.isPublic(method.getAccessFlags())
                  || method.isSynthetic()
                  || method.isConstructor()
                  || Flags.isBridge(method.getAccessFlags())) continue;
              String label = new String(method.getName()),
                  descriptor =
                      new String(method.getDescriptor()).replace('/', '.').replace('$', '.');
              List<String> args =
                  Arrays.stream(Signature.getParameterTypes(descriptor))
                      .map(Signature::toString)
                      .toList();
              String key = label + "(" + String.join(",", args) + ")";
              String signature =
                  Signature.toString(Signature.getReturnType(descriptor))
                      + " "
                      + label
                      + "("
                      + String.join(", ", args)
                      + ")";
              members.add(new Protocol.ApiEntry(type, "method", label, signature, key, origin));
            }
          }
        }
      }
    }
    classes.sort(Comparator.comparing(Protocol.ApiEntry::typeName));
    members.sort(
        Comparator.comparing(Protocol.ApiEntry::name)
            .thenComparing(Protocol.ApiEntry::typeName)
            .thenComparing(Protocol.ApiEntry::key));
    packages = List.copyOf(directory.values());
    types = classes;
    methods = members;
  }
}
