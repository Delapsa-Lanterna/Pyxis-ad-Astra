package com.delapsalanterna.pyxis.javaanalysis;

import com.google.gson.*;
import java.util.*;
import java.util.stream.Collectors;
import org.eclipse.jdt.core.Flags;
import org.eclipse.jdt.core.compiler.IProblem;
import org.eclipse.jdt.core.dom.*;

/** Context actions are derived from the same bindings as their eventual edit plans. */
final class SourceGeneration {
  static final Set<String> PURPOSES =
      Set.of("actions", "addOverride", "implement", "constructor", "getters", "setters");

  static void plan(
      AnalysisProject project,
      Protocol.Request request,
      String file,
      Map<String, List<Protocol.TextEdit>> edits,
      JsonObject result,
      List<String> conflicts)
      throws Exception {
    String purpose = request.purpose(), source = project.copies.get(file).getSource();
    CompilationUnit unit = project.asts.get(file);
    int offset = request.offset();
    ASTNode selected = NodeFinder.perform(unit, offset, 0);
    MethodDeclaration method = AstFacts.ancestor(selected, MethodDeclaration.class);
    TypeDeclaration type = AstFacts.ancestor(selected, TypeDeclaration.class);
    if (type == null
        && selected == unit
        && unit.types().size() == 1
        && unit.types().get(0) instanceof TypeDeclaration top) type = top;
    if (AstFacts.ancestor(selected, AbstractTypeDeclaration.class) != null
        && AstFacts.ancestor(selected, AbstractTypeDeclaration.class) != type) type = null;
    if (AstFacts.ancestor(selected, AnonymousClassDeclaration.class) != null) type = null;
    Map<String, List<String>> members = new LinkedHashMap<>();
    if (type != null && !type.isInterface() && type.resolveBinding() != null) {
      if (purpose.equals("actions") || purpose.equals("implement"))
        members.put(
            "implement",
            implementations(type.resolveBinding(), purpose.equals("implement") ? project : null));
      List<VariableDeclarationFragment> fields = new ArrayList<>();
      for (FieldDeclaration declaration : type.getFields())
        for (Object raw : declaration.fragments()) {
          var field = (VariableDeclarationFragment) raw;
          if (field.resolveBinding() != null) fields.add(field);
        }
      members.put("constructor", constructors(type, fields));
      var field = AstFacts.ancestor(selected, VariableDeclarationFragment.class);
      if (field != null && fields.contains(field)) fields = List.of(field);
      members.put("getters", accessors(type.resolveBinding(), fields, false));
      members.put("setters", accessors(type.resolveBinding(), fields, true));
    }
    boolean canOverride = overrides(method);
    if (purpose.equals("actions")) {
      List<String> actions = new ArrayList<>();
      if (method != null && request.choices() != null && request.choices().containsKey("end")) {
        actions.add("extractLocal");
        actions.add("extractMethod");
      }
      var selectedMethod = SourceSignature.selected(selected);
      if (selectedMethod != null
          && selectedMethod.getParameterTypes().length > 1
          && !selectedMethod.isVarargs()
          && selectedMethod.getDeclaringClass().isFromSource()) actions.add("changeSignature");
      if (source.startsWith("\ufeff")) actions.add("removeBom");
      if (!SourceImports.missingTypes(unit, offset).isEmpty()) actions.add("quickImport");
      if (canOverride) actions.add("addOverride");
      if (Arrays.stream(unit.getProblems())
          .anyMatch(
              p -> p.getID() == IProblem.UnusedImport || p.getID() == IProblem.DuplicateImport))
        actions.add("unusedImports");
      members.forEach(
          (key, values) -> {
            if (!values.isEmpty()) actions.add(key);
          });
      if (!SourceImports.missingTypes(unit, null).isEmpty()) actions.add("imports");
      result.add("actions", Protocol.JSON.toJsonTree(actions));
      return;
    }
    Protocol.TextEdit insertion;
    if (purpose.equals("addOverride") && canOverride) {
      int start =
          method.getJavadoc() == null
              ? method.getStartPosition()
              : method.getJavadoc().getStartPosition() + method.getJavadoc().getLength();
      while (start < source.length() && Character.isWhitespace(source.charAt(start))) start++;
      insertion =
          new Protocol.TextEdit(
              start,
              start,
              "@Override" + SourceFormat.newline(source) + SourceFormat.leading(source, start));
    } else {
      var generated = members.get(purpose);
      if (generated == null || generated.isEmpty()) {
        conflicts.add("no_matching_member");
        return;
      }
      insertion = SourceFormat.members(project, request, source, type, generated);
    }
    String updated = EditorQueries.apply(source, List.of(insertion));
    if (SourceChecks.newErrors(unit, SourceChecks.preview(project, file, updated)))
      conflicts.add("edit_compilation_changed");
    else edits.put(file, new ArrayList<>(List.of(insertion)));
  }

  static boolean overrides(MethodDeclaration declaration) {
    if (declaration == null || declaration.isConstructor()) return false;
    IMethodBinding method = declaration.resolveBinding();
    if (method == null || method.getDeclaringClass() == null) return false;
    for (var annotation : method.getAnnotations())
      if (annotation.getAnnotationType().getQualifiedName().equals("java.lang.Override"))
        return false;
    for (var ancestor : AstFacts.ancestors(method.getDeclaringClass()))
      for (var other : ancestor.getDeclaredMethods()) if (method.overrides(other)) return true;
    return false;
  }

  static String typeName(ITypeBinding type) {
    if (type.isArray()) return typeName(type.getElementType()) + "[]".repeat(type.getDimensions());
    if (type.isTypeVariable()) return type.getName();
    if (type.isWildcardType())
      return type.getBound() == null
          ? "?"
          : "?" + (type.isUpperbound() ? " extends " : " super ") + typeName(type.getBound());
    String name = type.getTypeDeclaration().getQualifiedName();
    if (name.isEmpty()) return type.getName();
    if (name.startsWith("java.lang.") && name.lastIndexOf('.') == 9) name = name.substring(10);
    if (type.getTypeArguments().length != 0)
      name +=
          Arrays.stream(type.getTypeArguments())
              .map(SourceGeneration::typeName)
              .collect(Collectors.joining(", ", "<", ">"));
    return name;
  }

  private static boolean matches(
      IMethodBinding method, String name, List<ITypeBinding> parameters) {
    if (!method.getName().equals(name) || method.getParameterTypes().length != parameters.size())
      return false;
    for (int i = 0; i < parameters.size(); i++)
      if (!method.getParameterTypes()[i].getErasure().isEqualTo(parameters.get(i).getErasure()))
        return false;
    return true;
  }

  private static List<String> accessors(
      ITypeBinding type, List<VariableDeclarationFragment> fields, boolean setter) {
    List<String> members = new ArrayList<>();
    for (var field : fields) {
      IVariableBinding binding = field.resolveBinding();
      int flags = binding.getModifiers();
      if (Flags.isFinal(flags) && setter || Flags.isStatic(flags) && Flags.isFinal(flags)) continue;
      String id = binding.getName(), value = typeName(binding.getType());
      boolean bool = value.equals("boolean");
      String stem =
          bool && id.length() > 2 && id.startsWith("is") && Character.isUpperCase(id.charAt(2))
              ? id.substring(2)
              : Character.toUpperCase(id.charAt(0)) + id.substring(1);
      String name = (setter ? "set" : bool ? "is" : "get") + stem;
      List<ITypeBinding> params = setter ? List.of(binding.getType()) : List.of();
      if (Arrays.stream(type.getDeclaredMethods()).anyMatch(m -> matches(m, name, params)))
        continue;
      String modifiers = Flags.isStatic(flags) ? "public static " : "public ";
      String receiver = Flags.isStatic(flags) ? type.getName() : "this";
      members.add(
          modifiers
              + (setter
                  ? "void " + name + "(" + value + " " + id + ") { " + receiver + "." + id + " = "
                      + id + "; }"
                  : value + " " + name + "() { return " + receiver + "." + id + "; }"));
    }
    return members;
  }

  private static List<String> constructors(
      TypeDeclaration type, List<VariableDeclarationFragment> fields) {
    List<String> args = new ArrayList<>(), assign = new ArrayList<>(), members = new ArrayList<>();
    List<ITypeBinding> signature = new ArrayList<>();
    boolean required = false;
    for (var field : fields) {
      var binding = field.resolveBinding();
      if (Flags.isStatic(binding.getModifiers()) || field.getInitializer() != null) continue;
      String id = binding.getName();
      required |= Flags.isFinal(binding.getModifiers());
      args.add(typeName(binding.getType()) + " " + id);
      signature.add(binding.getType());
      assign.add("this." + id + " = " + id + ";");
    }
    if (args.isEmpty()) return members;
    String name = type.getName().getIdentifier();
    for (var method : type.resolveBinding().getDeclaredMethods()) {
      if (!method.isConstructor()) continue;
      if (matches(method, name, signature)) return List.of();
      // Adding the first constructor must preserve callers of the implicit no-arg constructor.
      if (method.isDefaultConstructor() && !required) {
        int flags = type.getModifiers();
        String access =
            Flags.isPublic(flags)
                ? "public "
                : Flags.isPrivate(flags)
                    ? "private "
                    : Flags.isProtected(flags) ? "protected " : "";
        members.add(access + name + "() {}");
      }
    }
    members.add(
        "public "
            + name
            + "("
            + String.join(", ", args)
            + ") { "
            + String.join(" ", assign)
            + " }");
    return members;
  }

  private static List<String> implementations(ITypeBinding type, AnalysisProject project)
      throws Exception {
    List<IMethodBinding> known = new ArrayList<>(List.of(type.getDeclaredMethods()));
    List<IMethodBinding> candidates = new ArrayList<>();
    for (var parent : AstFacts.ancestors(type)) {
      for (var method : parent.getDeclaredMethods()) {
        int flags = method.getModifiers();
        if (method.isConstructor()
            || Flags.isStatic(flags)
            || Flags.isPrivate(flags)
            || method.isSynthetic()) continue;
        if (!Flags.isPublic(flags)
            && !Flags.isProtected(flags)
            && !Objects.equals(parent.getPackage().getName(), type.getPackage().getName()))
          continue;
        if (Flags.isAbstract(flags)) candidates.add(method);
        else known.add(method);
      }
    }
    Map<String, IMethodBinding> missing = new LinkedHashMap<>();
    for (var method : candidates) {
      if (known.stream()
          .anyMatch(
              m ->
                  m.overrides(method)
                      || m.getName().equals(method.getName())
                          && m.isSubsignature(method)
                          && !method
                              .getDeclaringClass()
                              .isSubTypeCompatible(m.getDeclaringClass()))) continue;
      String key =
          method.getName()
              + Arrays.stream(method.getParameterTypes())
                  .map(t -> t.getErasure().getQualifiedName())
                  .toList();
      IMethodBinding existing = missing.get(key);
      if (existing == null || method.getReturnType().isSubTypeCompatible(existing.getReturnType()))
        missing.put(key, method);
    }
    List<String> result = new ArrayList<>();
    for (var entry : missing.values())
      result.add(project == null ? entry.getName() : stub(project, entry));
    return result;
  }

  private static String stub(AnalysisProject project, IMethodBinding method) throws Exception {
    List<String> params = new ArrayList<>(), variables = new ArrayList<>();
    String[] names = method.getParameterNames();
    ITypeBinding[] types = method.getParameterTypes();
    // The binary binding may expose only arg0, arg1 even with a source attachment. Verify
    // the exact declaration key before taking names and keep the substituted parameter types.
    var source = project.binaries.attached(project, method);
    if (source != null
        && project
                .binaries
                .unit(project, source)
                .findDeclaringNode(method.getMethodDeclaration().getKey())
            instanceof MethodDeclaration original
        && original.parameters().size() == types.length) {
      names = new String[types.length];
      for (int i = 0; i < names.length; i++)
        names[i] =
            ((SingleVariableDeclaration) original.parameters().get(i)).getName().getIdentifier();
    }
    for (int i = 0; i < types.length; i++) {
      String name = i < names.length ? names[i] : "arg" + i;
      String value = typeName(types[i]);
      if (method.isVarargs() && i == types.length - 1)
        value = typeName(types[i].getComponentType()) + "...";
      params.add(value + " " + name);
    }
    for (var parameter : method.getTypeParameters()) {
      var bounds =
          Arrays.stream(parameter.getTypeBounds())
              .map(SourceGeneration::typeName)
              .filter(n -> !n.equals("Object"))
              .toList();
      variables.add(
          parameter.getName() + (bounds.isEmpty() ? "" : " extends " + String.join(" & ", bounds)));
    }
    String parameters = variables.isEmpty() ? "" : "<" + String.join(", ", variables) + "> ";
    String result = typeName(method.getReturnType());
    String body =
        result.equals("void")
            ? ""
            : "return "
                + (!method.getReturnType().isPrimitive()
                    ? "null"
                    : result.equals("boolean") ? "false" : "0")
                + ";";
    return "@Override public "
        + parameters
        + result
        + " "
        + method.getName()
        + "("
        + String.join(", ", params)
        + ") {"
        + body
        + "}";
  }

  private SourceGeneration() {}
}
