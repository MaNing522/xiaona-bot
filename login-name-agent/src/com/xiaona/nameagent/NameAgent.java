package com.xiaona.nameagent;

import org.objectweb.asm.ClassReader;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.ClassWriter;
import org.objectweb.asm.Label;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.security.ProtectionDomain;
import java.util.Set;

/**
 * 登录服兼容中文游戏ID。
 *
 * <p>原版 {@code net.minecraft.util.StringUtil#isValidPlayerName(String)}（Yarn 映射里叫
 * {@code StringHelper}）只认 ASCII，中文名在登录握手阶段就被判非法并抛
 * {@code IllegalArgumentException}，连接被异常关闭（Velocity 侧表现为 login 服务器意外断开）。
 * Paper 的 {@code CraftPlayerProfile#createAuthLibProfile} 也会调这个方法校验名字。
 * 这里在类加载时把这两个类里的同名方法替换成内联的「1~16 个 Unicode 字母/数字/下划线」校验，
 * 规则与主服一致。逻辑全部内联在字节码里，不依赖 agent 的其它类（Paper 的类加载器看不到 agent 类路径）。
 */
public final class NameAgent implements Opcodes {
    /** Paper（Mojang 映射）下的类名 */
    private static final String TARGET_MOJANG = "net/minecraft/util/StringUtil";
    /** Fabric/Yarn 映射下的类名（兼容旧环境） */
    private static final String TARGET_YARN = "net/minecraft/util/StringHelper";
    private static final Set<String> TARGET_CLASSES = Set.of(TARGET_MOJANG, TARGET_YARN);
    private static final String TARGET_METHOD = "isValidPlayerName";
    private static final String TARGET_DESC = "(Ljava/lang/String;)Z";

    private NameAgent() {}

    public static void premain(String args, Instrumentation inst) {
        inst.addTransformer(new NameTransformer());
        System.out.println("[XiaonaNameAgent] 已加载：放宽登录名校验（支持中文ID）");
    }

    public static void agentmain(String args, Instrumentation inst) {
        premain(args, inst);
    }

    private static final class NameTransformer implements ClassFileTransformer {
        @Override
        public byte[] transform(ClassLoader loader, String className, Class<?> classBeingRedefined,
                                ProtectionDomain pd, byte[] bytes) {
            if (className == null || !TARGET_CLASSES.contains(className)) return null;
            try {
                ClassReader reader = new ClassReader(bytes);
                // 需要重新计算 StackMapTable（Java 21 强制校验）
                ClassWriter writer = new ClassWriter(ClassWriter.COMPUTE_FRAMES | ClassWriter.COMPUTE_MAXS) {
                    @Override
                    protected String getCommonSuperClass(String type1, String type2) {
                        try {
                            ClassLoader cl = loader != null ? loader : ClassLoader.getSystemClassLoader();
                            Class<?> c1 = Class.forName(type1.replace('/', '.'), false, cl);
                            Class<?> c2 = Class.forName(type2.replace('/', '.'), false, cl);
                            if (c1.isAssignableFrom(c2)) return type1;
                            if (c2.isAssignableFrom(c1)) return type2;
                            if (c1.isInterface() || c2.isInterface()) return "java/lang/Object";
                            do {
                                c1 = c1.getSuperclass();
                            } while (c1 != null && !c1.isAssignableFrom(c2));
                            return c1 == null ? "java/lang/Object" : c1.getName().replace('.', '/');
                        } catch (Throwable t) {
                            return "java/lang/Object";
                        }
                    }
                };
                boolean[] patched = {false};
                reader.accept(new ClassVisitor(ASM9, writer) {
                    @Override
                    public MethodVisitor visitMethod(int access, String name, String desc,
                                                     String signature, String[] exceptions) {
                        if (!TARGET_METHOD.equals(name) || !TARGET_DESC.equals(desc)) {
                            return super.visitMethod(access, name, desc, signature, exceptions);
                        }
                        patched[0] = true;
                        MethodVisitor mv = super.visitMethod(access, name, desc, signature, exceptions);
                        // 直接把新方法体写给 ClassWriter（原方法指令全部丢弃，由下面返回的空 visitor 吞掉）
                        boolean isStatic = (access & ACC_STATIC) != 0;
                        int base = isStatic ? 0 : 1; // 参数 name 的槽位
                        Label loop = new Label();
                        Label next = new Label();
                        Label ok = new Label();
                        Label fail = new Label();
                        mv.visitCode();
                        // if (name == null) return false;
                        mv.visitVarInsn(ALOAD, base);
                        mv.visitJumpInsn(IFNULL, fail);
                        // int len = name.length();
                        mv.visitVarInsn(ALOAD, base);
                        mv.visitMethodInsn(INVOKEVIRTUAL, "java/lang/String", "length", "()I", false);
                        mv.visitVarInsn(ISTORE, base + 1);
                        // if (len == 0 || len > 16) return false;
                        mv.visitVarInsn(ILOAD, base + 1);
                        mv.visitJumpInsn(IFEQ, fail);
                        mv.visitVarInsn(ILOAD, base + 1);
                        mv.visitIntInsn(BIPUSH, 16);
                        mv.visitJumpInsn(IF_ICMPGT, fail);
                        // int i = 0;
                        mv.visitInsn(ICONST_0);
                        mv.visitVarInsn(ISTORE, base + 2);
                        mv.visitLabel(loop);
                        // while (i < len)
                        mv.visitVarInsn(ILOAD, base + 2);
                        mv.visitVarInsn(ILOAD, base + 1);
                        mv.visitJumpInsn(IF_ICMPGE, ok);
                        // char c = name.charAt(i);
                        mv.visitVarInsn(ALOAD, base);
                        mv.visitVarInsn(ILOAD, base + 2);
                        mv.visitMethodInsn(INVOKEVIRTUAL, "java/lang/String", "charAt", "(I)C", false);
                        mv.visitVarInsn(ISTORE, base + 3);
                        // if (c == '_') continue;
                        mv.visitVarInsn(ILOAD, base + 3);
                        mv.visitIntInsn(BIPUSH, '_');
                        mv.visitJumpInsn(IF_ICMPEQ, next);
                        // if (!Character.isLetterOrDigit(c)) return false;
                        mv.visitVarInsn(ILOAD, base + 3);
                        mv.visitMethodInsn(INVOKESTATIC, "java/lang/Character", "isLetterOrDigit", "(C)Z", false);
                        mv.visitJumpInsn(IFEQ, fail);
                        mv.visitLabel(next);
                        mv.visitIincInsn(base + 2, 1);
                        mv.visitJumpInsn(GOTO, loop);
                        mv.visitLabel(ok);
                        mv.visitInsn(ICONST_1);
                        mv.visitInsn(IRETURN);
                        mv.visitLabel(fail);
                        mv.visitInsn(ICONST_0);
                        mv.visitInsn(IRETURN);
                        mv.visitMaxs(2, base + 4);
                        mv.visitEnd();
                        return new MethodVisitor(ASM9) {};
                    }
                }, 0);
                if (!patched[0]) {
                    System.out.println("[XiaonaNameAgent] " + className + " 里没找到 " + TARGET_METHOD + TARGET_DESC + "，未改写");
                    return null;
                }
                System.out.println("[XiaonaNameAgent] 已改写 " + className + "#" + TARGET_METHOD);
                return writer.toByteArray();
            } catch (Throwable t) {
                System.out.println("[XiaonaNameAgent] 改写失败，保持原版行为：" + t);
                return null;
            }
        }
    }
}
