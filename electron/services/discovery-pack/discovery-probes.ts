/**
 * 摸排采集命令清单。
 * 每条都要能被现有只读守卫放行；单测会逐条断言 admit。
 * 同一台主机上由执行器逐条跑，不并行。
 */
import type { DiscoveryProbe } from './discovery-types'

export const DISCOVERY_PROBES: DiscoveryProbe[] = [
  {
    id: 'identity',
    title: '主机名、内核与操作系统',
    dimension: 'host',
    required: true,
    command: 'hostname; uname -srm; cat /etc/os-release'
  },
  {
    id: 'cpu',
    title: 'CPU 型号与核数',
    dimension: 'cpu',
    required: true,
    command: "nproc; grep -m 1 'model name' /proc/cpuinfo"
  },
  {
    id: 'memory',
    title: '内存水位',
    dimension: 'memory',
    required: true,
    command: 'free -b'
  },
  {
    id: 'memory-proc',
    title: '内存水位（/proc/meminfo）',
    dimension: 'memory',
    required: false,
    command: 'cat /proc/meminfo'
  },
  {
    id: 'disk',
    title: '磁盘容量与使用率',
    dimension: 'disk',
    required: true,
    command: 'df -Pk'
  },
  {
    id: 'mount',
    title: '挂载点',
    dimension: 'mount',
    required: true,
    command: 'cat /proc/mounts'
  },
  {
    id: 'lsblk',
    title: '块设备',
    dimension: 'disk',
    required: false,
    command: 'lsblk -dn -o NAME,SIZE,TYPE,ROTA'
  },
  {
    id: 'process',
    title: '运行中进程与启动参数',
    dimension: 'process',
    required: true,
    command: 'ps -eo pid,user,pcpu,pmem,rss,args | head -n 400'
  },
  {
    id: 'listen',
    title: '端口监听',
    dimension: 'listen',
    required: true,
    command: 'ss -lntup'
  },
  {
    id: 'listen-netstat',
    title: '端口监听（netstat）',
    dimension: 'listen',
    required: false,
    command: 'netstat -lntup'
  },
  {
    id: 'connection',
    title: '活跃网络连接',
    dimension: 'connection',
    required: true,
    command: 'ss -antp | head -n 500'
  },
  {
    id: 'connection-netstat',
    title: '活跃网络连接（netstat）',
    dimension: 'connection',
    required: false,
    command: 'netstat -antp | head -n 500'
  },
  {
    id: 'systemd',
    title: 'systemd 运行中服务',
    dimension: 'service',
    required: false,
    command: 'systemctl list-units --type=service --state=running --no-pager --no-legend | head -n 200'
  },
  {
    id: 'docker-version',
    title: 'Docker 版本',
    dimension: 'middleware',
    required: false,
    command: 'docker version'
  },
  {
    id: 'docker-ps',
    title: 'Docker 容器',
    dimension: 'middleware',
    required: false,
    command: "docker ps --format '{{.Names}}|{{.Image}}|{{.Ports}}|{{.Status}}' | head -n 200"
  },
  {
    id: 'java-version',
    title: 'Java 版本',
    dimension: 'middleware',
    required: false,
    command: 'java -version'
  },
  {
    id: 'nginx-version',
    title: 'Nginx 版本',
    dimension: 'middleware',
    required: false,
    command: 'nginx -V'
  },
  {
    id: 'httpd-version',
    title: 'Apache httpd 版本',
    dimension: 'middleware',
    required: false,
    command: 'httpd -V'
  },
  {
    id: 'apache2-version',
    title: 'Apache2 版本',
    dimension: 'middleware',
    required: false,
    command: 'apache2 -V'
  },
  {
    id: 'redis-server-version',
    title: 'Redis 服务版本',
    dimension: 'middleware',
    required: false,
    command: 'redis-server --version'
  },
  {
    id: 'redis-info',
    title: 'Redis INFO',
    dimension: 'middleware',
    required: false,
    command: 'redis-cli INFO server'
  },
  {
    id: 'mysqld-version',
    title: 'MySQL 服务版本',
    dimension: 'middleware',
    required: false,
    command: 'mysqld --version'
  },
  {
    id: 'mariadbd-version',
    title: 'MariaDB 服务版本',
    dimension: 'middleware',
    required: false,
    command: 'mariadbd --version'
  },
  {
    id: 'mysql-version',
    title: 'MySQL 变量版本',
    dimension: 'middleware',
    required: false,
    command: 'mysql -N -e "SHOW VARIABLES LIKE \'version\'"'
  },
  {
    id: 'postgres-version',
    title: 'PostgreSQL 客户端版本',
    dimension: 'middleware',
    required: false,
    command: 'postgres --version'
  },
  {
    id: 'psql-version',
    title: 'PostgreSQL 服务版本',
    dimension: 'middleware',
    required: false,
    command: 'psql -c "SHOW server_version"'
  },
  {
    id: 'mongod-version',
    title: 'MongoDB 版本',
    dimension: 'middleware',
    required: false,
    command: 'mongod --version'
  },
  {
    id: 'node-version',
    title: 'Node 版本',
    dimension: 'middleware',
    required: false,
    command: 'node --version'
  },
  {
    id: 'python-version',
    title: 'Python 版本',
    dimension: 'middleware',
    required: false,
    command: 'python3 --version'
  },
  {
    id: 'nginx-conf',
    title: 'Nginx 配置基线',
    dimension: 'config',
    required: false,
    command: 'cat /etc/nginx/nginx.conf'
  },
  {
    id: 'redis-conf',
    title: 'Redis 配置基线',
    dimension: 'config',
    required: false,
    command: 'cat /etc/redis/redis.conf'
  },
  {
    id: 'redis-conf-alt',
    title: 'Redis 配置基线（/etc/redis.conf）',
    dimension: 'config',
    required: false,
    command: 'cat /etc/redis.conf'
  },
  {
    id: 'mysql-cnf',
    title: 'MySQL 配置基线',
    dimension: 'config',
    required: false,
    command: 'cat /etc/my.cnf'
  },
  {
    id: 'kafka-unit',
    title: 'Kafka 单元配置',
    dimension: 'config',
    required: false,
    command: 'systemctl cat kafka.service'
  }
]

export function probeById(id: string): DiscoveryProbe | undefined {
  return DISCOVERY_PROBES.find(probe => probe.id === id)
}
