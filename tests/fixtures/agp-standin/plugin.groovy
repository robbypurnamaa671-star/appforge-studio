// TEST DOUBLE for the Android Gradle Plugin, for machines that can't reach Google's Maven repository.
// It has the same DSL shape and evaluation order, and drives the real aapt2, javac, dx, apksigner and jarsigner,
// so the APK and AAB it produces are genuine. It is never used outside the tests.
import org.gradle.api.*
class Named { String name; Named(String n) { name = n }
  Object applicationId, versionName, versionCode, minSdk, targetSdk, applicationIdSuffix, versionNameSuffix, signingConfig, dimension
  def applicationId(v) { applicationId = v }; def versionName(v) { versionName = v }; def versionCode(v) { versionCode = v }
  def minSdkVersion(v) { minSdk = v }; def targetSdkVersion(v) { targetSdk = v }; def applicationIdSuffix(v) { applicationIdSuffix = v }
  def storeFile, storePassword, keyAlias, keyPassword; def methodMissing(String n, a) { null } }
class Split { boolean enable = true }; class Splits { Split abi = new Split(), density = new Split() }
class Ext { String namespace; Object compileSdk; Named defaultConfig = new Named('default'); Splits splits = new Splits(); NamedDomainObjectContainer<Named> buildTypes, productFlavors, signingConfigs
  Ext(Project p) { buildTypes = p.container(Named); productFlavors = p.container(Named); signingConfigs = p.container(Named); buildTypes.create('debug'); buildTypes.create('release'); signingConfigs.create('debug') }
  def namespace(v) { namespace = v }; def defaultConfig(Action<Named> a) { a.execute(defaultConfig) }
  def buildTypes(Action a) { a.execute(buildTypes) }; def productFlavors(Action a) { a.execute(productFlavors) }; def signingConfigs(Action a) { a.execute(signingConfigs) } }
class StandInPlugin implements Plugin<Project> {
  void apply(Project p) {
    def e = p.extensions.create('android', Ext, p)
    p.afterEvaluate { // like AGP: the model is read once, here
      (e.productFlavors.toList() ?: [null]).each { f ->
        def bt = e.buildTypes.getByName('release'), v = f ? f.name + 'Release' : 'release', dir = f ? "${f.name}/release" : 'release', cap = v.capitalize()
        def id = ((f?.applicationId ?: e.defaultConfig.applicationId) + (f?.applicationIdSuffix ?: '') + (bt.applicationIdSuffix ?: '')).toString()
        def vn = (f?.versionName ?: e.defaultConfig.versionName) + (bt.versionNameSuffix ?: ''), vc = f?.versionCode ?: e.defaultConfig.versionCode, ns = e.namespace, min = e.defaultConfig.minSdk ?: 21, tgt = e.defaultConfig.targetSdk ?: 23
        def signed = bt.signingConfig?.name == 'debug', out = p.layout.buildDirectory.asFile.get()
        def sh = { List c -> def pr = new ProcessBuilder(c.collect { it.toString() }).redirectErrorStream(true).start(); def t = pr.inputStream.text; if (pr.waitFor()) throw new GradleException(c[0].toString().tokenize('/').last() + ' failed\n' + t) }
        def make = { boolean proto ->
          def w = new File(out, "tmp/$v-$proto"); w.deleteDir(); w.mkdirs(); def jar = '/usr/lib/android-sdk/platforms/android-23/android.jar', src = p.file('src/main')
          p.copy { from new File(src, 'res'); into new File(w, 'res'); exclude '*-v31/**', '*-v24/**', 'drawable/ic_launcher_background.xml', 'mipmap-anydpi-v26/ic_launcher*' }
          def mf = new File(w, 'AndroidManifest.xml'); def m = new File(src, 'AndroidManifest.xml').text.replace('${applicationId}', id); if (!(m =~ /<manifest[^>]*package=/)) m = m.replaceFirst('<manifest', "<manifest package=\"$ns\""); mf.text = m.replaceAll(/\s+android:roundIcon="[^"]*"/, '') // android.jar here is API 23, which predates roundIcon
          sh(['aapt2', 'compile', '--dir', new File(w, 'res'), '-o', new File(w, 'c.zip')]); new File(w, 'gen').mkdirs(); def pk = new File(w, 'base.ap_')
          sh(['aapt2', 'link', '-I', jar, '--manifest', mf, '--rename-manifest-package', id, '--custom-package', ns, '--java', new File(w, 'gen'), '--auto-add-overlay', '--min-sdk-version', min, '--target-sdk-version', tgt, '--version-code', vc, '--version-name', vn, '--replace-version', '-o', pk] + (proto ? ['--proto-format'] : []) + (new File(src, 'assets').exists() ? ['-A', new File(src, 'assets')] : []) + [new File(w, 'c.zip')])
          def cls = new File(w, 'cls'); cls.mkdirs(); def js = (p.fileTree(new File(w, 'gen')) + p.fileTree(new File(src, 'java'))).filter { it.name.endsWith('.java') }.files
          sh(['javac', '-nowarn', '-source', '8', '-target', '8', '-bootclasspath', jar, '-d', cls] + js); sh(['dalvik-exchange', '--dex', "--output=${new File(w, 'classes.dex')}", cls]); return [w, pk] }
        p.tasks.register("assemble$cap") { doLast { def (w, pk) = make(false); def d = new File(out, "outputs/apk/$dir"); d.mkdirs(); def r = new File(d, "${p.name}-${f ? f.name + '-' : ''}release${signed ? '' : '-unsigned'}.apk"); p.ant.zip(destfile: new File(w, 'u.apk')) { zipfileset(src: pk); fileset(file: new File(w, 'classes.dex')) }
          if (signed) { def k = debugKey(w, sh); sh(['apksigner', 'sign', '--ks', k, '--ks-pass', 'pass:android', '--out', r, new File(w, 'u.apk')]) } else p.copy { from new File(w, 'u.apk'); into d; rename { r.name } } } }
        p.tasks.register("bundle$cap") { doLast { def (w, pk) = make(true); def d = new File(out, "outputs/bundle/$v"); d.mkdirs(); def r = new File(d, "${p.name}-release.aab"); r.delete(); new File(w, 'BundleConfig.pb').bytes = [0x0a, 0x08, 0x12, 0x06, 0x31, 0x2e, 0x31, 0x35, 0x2e, 0x36] as byte[]
          p.ant.zip(destfile: r) { fileset(file: new File(w, 'BundleConfig.pb')); zipfileset(src: pk, includes: 'AndroidManifest.xml', fullpath: 'base/manifest/AndroidManifest.xml'); zipfileset(src: pk, excludes: 'AndroidManifest.xml', prefix: 'base'); zipfileset(file: new File(w, 'classes.dex'), prefix: 'base/dex') }
          if (signed) sh(['jarsigner', '-keystore', debugKey(w, sh), '-storepass', 'android', r, 'androiddebugkey']) } }
      } } }
  static debugKey(File w, sh) { def k = new File(w, 'debug.keystore'); if (!k.exists()) sh(['keytool', '-genkeypair', '-keystore', k, '-storepass', 'android', '-alias', 'androiddebugkey', '-keyalg', 'RSA', '-dname', 'CN=Android Debug', '-validity', '10000']); k }
}
