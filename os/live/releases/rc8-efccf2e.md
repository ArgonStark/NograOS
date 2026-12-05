# NograOS RC8 boot report

RC8 is a Debian 13 amd64 live and install image with the branded GNOME desktop. [Exact source commit](https://github.com/ArgonStark/NograOS/commit/efccf2e7c19e1dbfec398e2b99e429ec86706f6f)

| Image metadata | Value |
| --- | --- |
| Filename | `NograOS-RC8-efccf2e-amd64.iso` |
| Exact size | 2,310,733,824 bytes |
| SHA-256 | `4782bed4a8643a3cc77f83b7f861ae7997a7efcdfad8c56156d168951ac2d3ae` |
| Git tree | `57a9698d3376253ad80b65e5084eb12e729bd3bd` |

## Boot and installation

| QEMU firmware | Live boot | Debian Installer to a disposable disk | Boot from installed disk with ISO removed |
| --- | --- | --- | --- |
| BIOS | Passed | Passed | Passed |
| UEFI | Passed | Passed | Passed |

The checksum matched before and after the UEFI test. The installed GNOME session opened native Mission Control, completed a mission with two child tasks and recorded 12 timeline events. The summary recovered from a deliberate fixture error. This offline run used a controlled local model fixture.

Physical boot testing is pending. To try the image, verify its SHA-256 and choose **Live system** from the boot menu. To install, choose **Start installer** and review the selected disk and partition changes before confirming.
